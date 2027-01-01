import { beginIdleTrackedWork } from "./task-admission.js";
import { createHash, randomUUID } from "node:crypto";
import type { ResolvedCompanyStorageBackend } from "../storage/company-storage-router.js";
import type { StorageProvider } from "../storage/types.js";
import type { RunLogStore, RunLogHandle, RunLogBeginInput } from "./run-log-store.js";
import { createObjectByteJournal, ObjectJournalSourcePrefixProofUnavailableError, acquireObjectJournalUpload, trackObjectJournalWriter,
  type ObjectJournalIOPriority, type ObjectJournalWriter } from "./object-byte-journal.js";
import { MAX_RUN_LOG_RECORD_BYTES } from "./run-log-record-limits.js";
import { notFound } from "../errors.js";

const MAX_SEGMENT_BYTES = 1024 * 1024;
const MAX_PENDING_BYTES = MAX_RUN_LOG_RECORD_BYTES;
const MAX_READ_BYTES = 4 * MAX_SEGMENT_BYTES;
const ALIGN_WINDOW_BYTES = 32_000;
// Most records are short, so the first alignment window rides along with the
// body read. Longer records continue with ALIGN_WINDOW_BYTES windows.
const ALIGN_FIRST_LOOKBACK_BYTES = 4096;
export interface ObjectRunLogStoreOptions {
  provider: StorageProvider;
  keyPrefix: string;
  flushMs?: number;
  segmentBytes?: number;
  /** Optional per-company BYO object storage resolver so company runs store segments in the company's bucket. */
  resolveCompanyBackend?: (companyId: string) => Promise<ResolvedCompanyStorageBackend | null>;

  assertWriterAuthority: (input: RunLogBeginInput) => Promise<void>;
}
interface PendingAppend {
  bytes: Buffer;
  sequence: number;
  sourceCursor: number;
  resolve: (bytes: number) => void;
  reject: (error: unknown) => void;
}
interface WriterState {
  journal: ReturnType<typeof createObjectByteJournal>;
  writer: ObjectJournalWriter;
  pending: PendingAppend[];
  pendingBytes: number;
  timer?: NodeJS.Timeout;
  flushing?: Promise<void>;
  closed: boolean;
  admitting: Set<Promise<unknown>>;
  failure?: unknown;
  signal?: AbortSignal;
  releaseUploadDemand: () => void;
  sourcePrefixVerified: boolean;
  coverageEligible: boolean;
  admittedSourceCursor: number;
}

export function createObjectRunLogStore(options: ObjectRunLogStoreOptions): RunLogStore {
  const flushMs = options.flushMs ?? 1000;
  const segmentBytes = options.segmentBytes ?? MAX_SEGMENT_BYTES;
  if (
    !Number.isSafeInteger(flushMs) ||
    flushMs < 1 ||
    flushMs > 30_000 ||
    !Number.isSafeInteger(segmentBytes) ||
    segmentBytes < 1024 ||
    segmentBytes > MAX_SEGMENT_BYTES
  )
    throw new Error("Invalid object log batching limits");
  const writers = new Map<RunLogHandle, WriterState>();
  let totalPendingBytes = 0;
  let admissionBytes = 0;
  let admissions = 0;
  const capacityWaiters = new Set<() => void>();
  const capacityChanged = () => {
    for (const wake of capacityWaiters) wake();
    capacityWaiters.clear();
  };
  function extractCompanyIdFromLogRef(logRef: string): string {
    const cleanRef = logRef.replace(/\.archive$/, "");
    if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(cleanRef)) {
      throw new Error("Invalid object log reference");
    }
    return cleanRef.split("/")[0]!;
  }
  function defaultJournal(logRef: string, readPriority?: ObjectJournalIOPriority) {
    extractCompanyIdFromLogRef(logRef);
    return createObjectByteJournal({
      provider: options.provider,
      prefix: `${options.keyPrefix}/segments-v1/${logRef}`,
      readPriority,
    });
  }
  function normalizedKeyPrefix(): string {
    return options.keyPrefix.replace(/^\/+/, "").replace(/\/+$/, "") || "run-logs";
  }
  function pendingMigrationMarkerKey(companyId: string, logRef: string): string {
    extractCompanyIdFromLogRef(logRef);
    return `${companyId}/${normalizedKeyPrefix()}/segments-v1/${logRef}/pending-default-migration-v1.json`;
  }
  function companyByoJournal(
    companyProvider: StorageProvider,
    companyId: string,
    logRef: string,
    readPriority?: ObjectJournalIOPriority,
  ) {
    extractCompanyIdFromLogRef(logRef);
    return createObjectByteJournal({
      provider: companyProvider,
      prefix: `${companyId}/${normalizedKeyPrefix()}/segments-v1/${logRef}`,
      readPriority,
    });
  }
  async function migrateFromDefaultJournal(
    input: RunLogBeginInput,
    logRef: string,
    companyProvider: StorageProvider,
    primaryStore: ReturnType<typeof createObjectByteJournal>,
    fallbackStore: ReturnType<typeof createObjectByteJournal>,
    markerKey: string,
  ): Promise<{
    store: ReturnType<typeof createObjectByteJournal>;
    writer: ObjectJournalWriter;
    sourcePrefixVerified: boolean;
  }> {
    // Fence any prior writer on the default bucket before migrating its committed prefix.
    const fencedLegacy = await fallbackStore.claim({
      assertAuthority: () => options.assertWriterAuthority(input),
      newRun: false,
      signal: input.signal,
    });
    const legacyPrefixVerified =
      fencedLegacy.head.generation > 1 &&
      (await fallbackStore.hasVerifiedSourcePrefix(fencedLegacy.head, input.signal));

    // Persist the unfinished-migration marker in the company's BYO bucket BEFORE claiming
    // primaryStore so interrupted migrations are tracked explicitly without making healthy
    // BYO journals depend on the instance default bucket.
    const markerBody = Buffer.from(
      JSON.stringify({ v: 1, legacyBytes: fencedLegacy.head.end }),
      "utf8",
    );
    await companyProvider.putObject({
      objectKey: markerKey,
      body: markerBody,
      contentType: "application/json",
      contentLength: markerBody.byteLength,
      signal: input.signal,
    });

    let migratedWriter = await primaryStore.claim({
      assertAuthority: () => options.assertWriterAuthority(input),
      newRun: false,
      signal: input.signal,
    });
    if (migratedWriter.head.end <= fencedLegacy.head.end) {
      if (migratedWriter.head.end > 0) {
        const primaryDigest = createHash("sha256");
        const legacyDigest = createHash("sha256");
        for (let off = 0; off < migratedWriter.head.end; off += segmentBytes) {
          const len = Math.min(segmentBytes, migratedWriter.head.end - off);
          primaryDigest.update(
            await primaryStore.readRange(migratedWriter.head, off, len, input.signal),
          );
          legacyDigest.update(
            await fallbackStore.readRange(fencedLegacy.head, off, len, input.signal),
          );
        }
        if (primaryDigest.digest("hex") !== legacyDigest.digest("hex")) {
          throw new Error("Interrupted run log migration prefix digest mismatch");
        }
      }
      for (
        let start = migratedWriter.head.end;
        start < fencedLegacy.head.end;
        start += segmentBytes
      ) {
        const length = Math.min(segmentBytes, fencedLegacy.head.end - start);
        const isLast = start + length >= fencedLegacy.head.end;
        const chunk = await fallbackStore.readRange(
          fencedLegacy.head,
          start,
          length,
          input.signal,
        );
        if (chunk.byteLength !== length) {
          throw new Error(
            "Incomplete prefix read while migrating resumed run log to company BYO storage",
          );
        }
        migratedWriter = await primaryStore.append(
          migratedWriter,
          chunk,
          input.signal,
          isLast ? fencedLegacy.head.sequence : migratedWriter.head.sequence,
          isLast ? fencedLegacy.head.sourceCursor : migratedWriter.head.sourceCursor,
        );
      }
      if (
        migratedWriter.head.end === fencedLegacy.head.end &&
        legacyPrefixVerified &&
        !(await primaryStore.hasVerifiedSourcePrefix(migratedWriter.head, input.signal))
      ) {
        migratedWriter = await primaryStore.recordVerifiedSourcePrefix(
          migratedWriter,
          fencedLegacy.head.sourceCursor,
          input.signal,
        );
      }
    }

    // Migration complete: remove the marker so future resumes and live reads stay 100% on the BYO bucket.
    await companyProvider.deleteObject({ objectKey: markerKey, signal: input.signal });
    const sourcePrefixVerified =
      migratedWriter.head.generation > 1 &&
      (await primaryStore.hasVerifiedSourcePrefix(migratedWriter.head, input.signal));
    return { store: primaryStore, writer: migratedWriter, sourcePrefixVerified };
  }
  async function claimWriteJournal(
    input: RunLogBeginInput,
    logRef: string,
  ): Promise<{
    store: ReturnType<typeof createObjectByteJournal>;
    writer: ObjectJournalWriter;
    sourcePrefixVerified: boolean;
  }> {
    const custom = options.resolveCompanyBackend
      ? await options.resolveCompanyBackend(input.companyId)
      : null;
    if (!custom) {
      const store = defaultJournal(logRef);
      const writer = await store.claim({
        assertAuthority: () => options.assertWriterAuthority(input),
        newRun: input.newRun,
        signal: input.signal,
      });
      const sourcePrefixVerified =
        writer.head.generation > 1 && (await store.hasVerifiedSourcePrefix(writer.head, input.signal));
      return { store, writer, sourcePrefixVerified };
    }

    const primaryStore = companyByoJournal(custom.provider, input.companyId, logRef);
    if (input.newRun === true) {
      const writer = await primaryStore.claim({
        assertAuthority: () => options.assertWriterAuthority(input),
        newRun: true,
        signal: input.signal,
      });
      return { store: primaryStore, writer, sourcePrefixVerified: false };
    }

    // Only consult defaultJournal when fallbackReadDefault is enabled AND either:
    // (a) no BYO journal exists yet for this resumed run, or
    // (b) a pending-default-migration marker exists in the BYO bucket from an interrupted migration.
    // Open BYO journals without an unfinished migration never touch the instance default bucket!
    if (custom.fallbackReadDefault) {
      const markerKey = pendingMigrationMarkerKey(input.companyId, logRef);
      const existingPrimaryHead = await primaryStore.head(input.signal);
      if (!existingPrimaryHead || existingPrimaryHead.head.deleted) {
        const fallbackStore = defaultJournal(logRef);
        const existingFallbackHead = await fallbackStore.head(input.signal);
        if (existingFallbackHead && !existingFallbackHead.head.deleted) {
          return migrateFromDefaultJournal(
            input,
            logRef,
            custom.provider,
            primaryStore,
            fallbackStore,
            markerKey,
          );
        }
      } else if (!existingPrimaryHead.head.closed) {
        const pendingMarker = await custom.provider.headObject({
          objectKey: markerKey,
          signal: input.signal,
        });
        if (pendingMarker.exists) {
          const fallbackStore = defaultJournal(logRef);
          return migrateFromDefaultJournal(
            input,
            logRef,
            custom.provider,
            primaryStore,
            fallbackStore,
            markerKey,
          );
        }
      }
    }

    const writer = await primaryStore.claim({
      assertAuthority: () => options.assertWriterAuthority(input),
      newRun: input.newRun,
      signal: input.signal,
    });
    const sourcePrefixVerified =
      writer.head.generation > 1 &&
      (await primaryStore.hasVerifiedSourcePrefix(writer.head, input.signal));
    return { store: primaryStore, writer, sourcePrefixVerified };
  }
  async function resolveReadSnapshot(
    handle: RunLogHandle,
    opts: { signal?: AbortSignal; priority?: ObjectJournalIOPriority },
  ): Promise<{
    store: ReturnType<typeof createObjectByteJournal>;
    snapshot: ObjectJournalWriter | null | undefined;
  }> {
    const activeWriter = writers.get(handle);
    if (activeWriter) {
      const snap = (await activeWriter.journal.head(opts.signal)) ?? activeWriter.writer;
      return { store: activeWriter.journal, snapshot: snap };
    }
    const priority = opts.priority ?? "interactive";
    const companyId = extractCompanyIdFromLogRef(handle.logRef);
    const custom = options.resolveCompanyBackend
      ? await options.resolveCompanyBackend(companyId)
      : null;
    if (custom) {
      const primaryStore = companyByoJournal(custom.provider, companyId, handle.logRef, priority);
      const primarySnap = await primaryStore.head(opts.signal);
      if (primarySnap && !primarySnap.head.deleted) {
        if (!primarySnap.head.closed && custom.fallbackReadDefault) {
          const markerKey = pendingMigrationMarkerKey(companyId, handle.logRef);
          const pendingMarker = await custom.provider.headObject({
            objectKey: markerKey,
            signal: opts.signal,
          });
          if (pendingMarker.exists) {
            const fallbackStore = defaultJournal(handle.logRef, priority);
            const fallbackSnap = await fallbackStore.head(opts.signal);
            if (
              fallbackSnap &&
              !fallbackSnap.head.deleted &&
              fallbackSnap.head.end > primarySnap.head.end
            ) {
              return { store: fallbackStore, snapshot: fallbackSnap };
            }
          }
        }
        return { store: primaryStore, snapshot: primarySnap };
      }
      if (!custom.fallbackReadDefault) {
        return { store: primaryStore, snapshot: primarySnap };
      }
    }
    const fallbackStore = defaultJournal(handle.logRef, priority);
    return { store: fallbackStore, snapshot: await fallbackStore.head(opts.signal) };
  }
  function schedule(state: WriterState) {
    if (state.closed || state.failure || state.timer || state.flushing || !state.pending.length)
      return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void flush(state).catch(() => undefined);
    }, flushMs);
  }
  async function flush(state: WriterState): Promise<void> {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state.flushing) {
      await state.flushing;
      return flush(state);
    }
    if (state.failure) throw state.failure;
    if (!state.pending.length) return;
    const batch = state.pending.splice(0);
    const bytes = Buffer.concat(batch.map((p) => p.bytes));
    state.flushing = (async () => {
      let release: (() => void) | undefined;
      try {
        release = await acquireObjectJournalUpload(state.signal);
        state.writer = await state.journal.append(
          state.writer,
          bytes,
          state.signal,
          batch.reduce(
            (cursor, item) => Math.max(cursor, item.sequence),
            state.writer.head.sequence,
          ),
          batch.reduce(
            (cursor, item) => Math.max(cursor, item.sourceCursor),
            state.writer.head.sourceCursor,
          ),
        );
        if (state.sourcePrefixVerified) {
          try {
            state.writer = await state.journal.recordVerifiedSourcePrefix(
              state.writer, state.writer.head.sourceCursor, state.signal,
            );
          } catch (error) {
            if (!(error instanceof ObjectJournalSourcePrefixProofUnavailableError)) throw error;
            // The byte/index/head append is already committed. Lose only the
            // optional provenance optimization; later appends remain deliverable.
            state.writer = error.writer;
            state.sourcePrefixVerified = false;
            state.coverageEligible = false;
          }
        }
        for (const item of batch) item.resolve(item.bytes.length);
      } catch (error) {
        state.failure = error;
        const waiting = state.pending.splice(0);
        const waitingBytes = waiting.reduce((sum, item) => sum + item.bytes.length, 0);
        state.pendingBytes -= waitingBytes;
        totalPendingBytes -= waitingBytes;
        for (const item of [...batch, ...waiting]) item.reject(error);
        throw error;
      } finally {
        state.pendingBytes -= bytes.length;
        totalPendingBytes -= bytes.length;
        capacityChanged();
        release?.();
        state.flushing = undefined;
        schedule(state);
      }
    })();
    await state.flushing;
  }
  async function enqueue(handle: RunLogHandle, event: Parameters<RunLogStore["append"]>[1]) {
    const state = writers.get(handle);
    if (!state || state.closed) throw new Error("Object run log writer is closed");
    const admission = admit(state, handle, event);
    state.admitting.add(admission);
    try { return await admission; }
    finally { state.admitting.delete(admission); }
  }
  async function admit(state: WriterState, handle: RunLogHandle, event: Parameters<RunLogStore["append"]>[1]) {
    state.signal?.throwIfAborted();
    if (state.failure) throw state.failure;
    const bytes = Buffer.from(
      `${JSON.stringify({
        ts: event.ts,
        attemptId: handle.attemptId,
        stream: event.stream,
        chunk: event.chunk,
        ...(event.seq === undefined ? {} : { seq: event.seq }),
      })}\n`,
    );
    if (bytes.length > MAX_PENDING_BYTES)
      throw new Error("Object run log record exceeds pending-byte limit");
    let waiting = false;
    try {
      while (
        state.pendingBytes + bytes.length > MAX_PENDING_BYTES ||
        totalPendingBytes + bytes.length > 64 * MAX_SEGMENT_BYTES
      ) {
        if (state.failure) throw state.failure;
        if (!waiting) {
          if (admissions >= 32 || admissionBytes + bytes.length > MAX_PENDING_BYTES)
            throw new Error("Object run log admission capacity exceeded");
          waiting = true;
          admissions++;
          admissionBytes += bytes.length;
        }
        for (const writer of writers.values())
          if (writer.pending.length) void flush(writer).catch(() => undefined);
        await new Promise<void>((resolve, reject) => {
          const wake = () => {
            state.signal?.removeEventListener("abort", abort);
            resolve();
          };
          const abort = () => {
            capacityWaiters.delete(wake);
            reject(state.signal!.reason);
          };
          state.signal?.addEventListener("abort", abort, { once: true });
          capacityWaiters.add(wake);
        });
      }
      state.signal?.throwIfAborted();
      if (state.failure) throw state.failure;
      if (event.preservesSourceCoverage !== true || event.sourceCursor !== undefined &&
        (!Number.isSafeInteger(event.sourceCursor) || event.sourceCursor <= state.admittedSourceCursor)) {
        state.sourcePrefixVerified = false;
        state.coverageEligible = false;
      }
      state.admittedSourceCursor = Math.max(state.admittedSourceCursor, event.sourceCursor ?? 0);
      state.pendingBytes += bytes.length;
      totalPendingBytes += bytes.length;
      const finishIdle = beginIdleTrackedWork();
      const committed = new Promise<number>((resolve, reject) =>
        state.pending.push({
          bytes,
          sourceCursor: event.sourceCursor ?? state.writer.head.sourceCursor,
          sequence: event.seq ?? state.writer.head.sequence,
          resolve,
          reject,
        }),
      ).finally(finishIdle);
      if (state.pendingBytes >= segmentBytes) void flush(state).catch(() => undefined);
      else schedule(state);
      return { committed };
    } finally {
      if (waiting) {
        admissions--;
        admissionBytes -= bytes.length;
      }
    }
  }
  return {
    async begin(input) {
      const logRef = `${input.companyId}/${input.agentId}/${input.runId}`;
      const { store, writer, sourcePrefixVerified } = await claimWriteJournal(input, logRef);
      const handle: RunLogHandle = {
        store: "s3_segments",
        logRef,
        attemptId: randomUUID(),
        initialBytes: writer.head.end,
        initialSequence: writer.head.sequence,
        initialSourceCursor: writer.head.sourceCursor,
        initialSourcePrefixVerified: sourcePrefixVerified,
      };
      writers.set(handle, {
        journal: store,
        writer,
        pending: [],
        pendingBytes: 0,
        closed: false,
        admitting: new Set(),
        signal: input.signal,
        releaseUploadDemand: trackObjectJournalWriter(),
        sourcePrefixVerified,
        coverageEligible: true,
        admittedSourceCursor: writer.head.sourceCursor,
      });
      return handle;
    },
    enqueue,
    async append(handle, event) {
      return (await enqueue(handle, event)).committed;
    },
    async flush(handle) {
      const state = writers.get(handle);
      if (!state) throw new Error("Object run log writer not found");
      await flush(state);
    },
    async recordVerifiedSourcePrefix(handle, sourceCursor) {
      const state = writers.get(handle);
      if (!state || state.closed) throw new Error("Object run log writer is closed");
      if (!state.coverageEligible) throw new Error("native_log_source_prefix_changed");
      await flush(state);
      if (!state.coverageEligible) throw new Error("native_log_source_prefix_changed");
      // Serialize metadata publication with byte flushes, including diagnostics
      // admitted while the one-time source proof is being recorded.
      state.flushing = (async () => {
        try {
          let proofUnavailable = false;
          try {
            state.writer = await state.journal.recordVerifiedSourcePrefix(state.writer, sourceCursor, state.signal);
          } catch (error) {
            if (!(error instanceof ObjectJournalSourcePrefixProofUnavailableError)) throw error;
            state.writer = error.writer;
            proofUnavailable = true;
          }
          if (!state.coverageEligible) throw new Error("native_log_source_prefix_changed");
          state.sourcePrefixVerified = !proofUnavailable;
          if (proofUnavailable) state.coverageEligible = false;
          state.admittedSourceCursor = Math.max(state.admittedSourceCursor, sourceCursor);
          handle.initialSourcePrefixVerified = state.sourcePrefixVerified;
          handle.initialSourceCursor = sourceCursor;
          handle.initialBytes = state.writer.head.end;
          handle.initialSequence = state.writer.head.sequence;
        } finally {
          state.flushing = undefined;
          schedule(state);
        }
      })();
      await state.flushing;
    },
    async finalize(handle, finalizeOptions) {
      const state = writers.get(handle);
      if (!state) throw new Error("Object run log writer not found");
      state.closed = true;
      capacityChanged();
      try {
        await flush(state);
        await Promise.allSettled([...state.admitting]);
        await flush(state);
        state.writer = await state.journal.close(state.writer, state.signal);
        if (finalizeOptions?.computeDigest === false)
          return { bytes: state.writer.head.end, sha256: null, compressed: false };
        const hash = createHash("sha256");
        for (let start = 0; start < state.writer.head.end; start += MAX_READ_BYTES) {
          hash.update(
            await state.journal.readRange(state.writer.head, start, MAX_READ_BYTES, state.signal),
          );
        }
        return { bytes: state.writer.head.end, sha256: hash.digest("hex"), compressed: false };
      } catch {
        process.emitWarning(
          "Run log persistence is incomplete; final size and digest are unknown.",
        );
        return { bytes: null, sha256: null, compressed: false };
      } finally {
        writers.delete(handle);
        state.releaseUploadDemand();
      }
    },
    async read(handle, opts = {}) {
      if (handle.store !== "s3_segments" && handle.store !== "s3_archive") throw new Error("Invalid object run log backend");
      const { store, snapshot } = await resolveReadSnapshot(handle, opts);
      if (!snapshot || snapshot.head.deleted) throw notFound("Run log not found");
      const offset = Math.max(0, opts.offset ?? 0),
        limit = opts.limitBytes ?? 256_000;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_READ_BYTES)
        throw new Error("Invalid object log read limit");
      const bodyLimit = Math.min(MAX_READ_BYTES, limit + 3);
      // Read the alignment window and the body in one range, so a tail read
      // walks the index once instead of once for each part.
      const lookback = opts.alignStartToRecord && offset > 0
        ? Math.min(offset, ALIGN_FIRST_LOOKBACK_BYTES, MAX_READ_BYTES - bodyLimit)
        : 0;
      const window = await store.readRange(
        snapshot.head,
        offset - lookback,
        lookback + bodyLimit,
        opts.signal,
      );
      const lookbackBytes = window.subarray(0, lookback);
      const fetched = window.subarray(lookback);
      let end = Math.min(limit, fetched.length);
      while (end < fetched.length && (fetched[end]! & 0xc0) === 0x80) end++;
      if (
        end === fetched.length &&
        offset + end < snapshot.head.end &&
        fetched.length === MAX_READ_BYTES
      ) {
        let lead = end - 1;
        while (lead >= 0 && (fetched[lead]! & 0xc0) === 0x80) lead--;
        const first = fetched[lead] ?? 0;
        const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
        if (end - lead < width) end = lead;
      }
      const bytes = fetched.subarray(0, end);
      const nextOffset =
        offset + bytes.length < snapshot.head.end ? offset + bytes.length : undefined;
      if (!opts.alignStartToRecord || offset === 0 || bytes.length === 0)
        return { content: bytes.toString("utf8"), nextOffset };
      const parts = [bytes];
      let before = offset;
      if (lookback > 0) {
        const boundary = lookbackBytes.lastIndexOf(10);
        parts.unshift(lookbackBytes.subarray(boundary + 1));
        before = boundary >= 0 ? 0 : offset - lookback;
        if (before > 0 && parts.reduce((n, part) => n + part.length, 0) > MAX_PENDING_BYTES)
          throw new Error("Object log record exceeds read alignment limit");
      }

      while (before > 0) {
        const start = Math.max(0, before - ALIGN_WINDOW_BYTES);
        const prefix = await store.readRange(snapshot.head, start, before - start, opts.signal);
        const boundary = prefix.lastIndexOf(10);
        parts.unshift(prefix.subarray(boundary + 1));
        if (boundary >= 0) break;
        before = start;
        if (parts.reduce((n, part) => n + part.length, 0) > MAX_PENDING_BYTES)
          throw new Error("Object log record exceeds read alignment limit");
      }
      return {
        content: Buffer.concat(parts).toString("utf8"),
        nextOffset: nextOffset ?? offset + bytes.length,
      };
    },
    async remove(handle, signal) {
      if (handle.store !== "s3_segments" && handle.store !== "s3_archive") throw new Error("Invalid object run log backend");
      const companyId = extractCompanyIdFromLogRef(handle.logRef);
      const custom = options.resolveCompanyBackend
        ? await options.resolveCompanyBackend(companyId)
        : null;
      if (custom) {
        await custom.provider
          .deleteObject({
            objectKey: pendingMigrationMarkerKey(companyId, handle.logRef),
            signal,
          })
          .catch(() => {});
        await companyByoJournal(custom.provider, companyId, handle.logRef, "background").remove(signal);
        const dj = defaultJournal(handle.logRef, "background");
        if ((await dj.head(signal)) !== null) {
          await dj.remove(signal);
        }
        return;
      }
      await defaultJournal(handle.logRef, "background").remove(signal);
    },
    async flushInflightMirrors() {
      await Promise.all([...writers.values()].map(flush));
    },
  };
}
