import { readNativeCheckpointRetirement } from "./native-runner-checkpoint-retirement.js";
import { NATIVE_PREPARATION_FENCING_VERSION } from "./native-active-runs.js";
import { liveRunRecoveryCommitNotifications, notifyLiveRunRecovery, publishLiveRunRecoverySettled } from "../live-run-recovery-notifications.js";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { deflateRaw, inflateRaw, inflateRawSync } from "node:zlib";
import { and, eq, exists, gt, isNotNull, isNull, lte, inArray, notExists, or, sql, type SQL } from "drizzle-orm";
import { checkpointDb, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, nativeRunnerCheckpoints, primeDatabaseWorkTransactionId, type Db } from "@paperclipai/db";
import { DATABASE_WORK_CHANNEL } from "@paperclipai/db/work-signals";
import { inspectDurablePrpCheckpointHeader, inspectUnauthenticatedBootstrapCheckpoint, inspectUnauthenticatedContinuationCheckpoint, inspectUnclaimedBootstrapCheckpoint, decodeDurablePrpCheckpoint, nativeRunnerCheckpointError, type DurablePrpCheckpoint, type DurablePrpControlPlane, type DurableRecoveryIdentity, type NativeRunnerCheckpointErrorCode } from "../../vendor/paperclip-runner/index.js";
import { copyLocalEncryptedCipherKey, createLocalEncryptedCipher, deriveLocalEncryptedInstanceSecret } from "../../secrets/local-encrypted-provider.js";
import {
  CHECKPOINT_CRYPTO_WORKER_LIMIT,
  decryptCheckpointPartsOffThread,
  encryptCheckpointPartsOffThread,
} from "./native-runner-checkpoint-crypto-pool.js";
import { legacyControllerBootId } from "../legacy-controller-lease.js";
import { assertNativeSourceCheckpointConsumer, lockSourceRecoveryCoordinators } from "./native-source-recovery-ownership.js";
import { runnerdStateHasNoProviderTurn, runnerdStateIsIncompleteBootstrap } from "./native-bootstrap-proof.js";
import { NATIVE_RETAINED_OWNER_WAIT } from "./native-recovery-wait-codes.js";
import { OWN_PROCESS_START_EVENT_TYPES } from "../native-process-start-events.js";
import { SAME_RUN_RESUME_DISPOSITION } from "./same-run-resume-disposition.js";

type Binding = { companyId: string; issueId: string; runId: string };
export { nativeRunnerCheckpointError, type NativeRunnerCheckpointErrorCode };
export const NATIVE_CHECKPOINT_HEADER_INSPECTION_MAX_BYTES = 1024 * 1024;
export const NATIVE_CHECKPOINT_INSPECTION_TOTAL_MAX_BYTES = 8 * 1024 * 1024;
export type NativeRunnerCheckpointOwner = Binding & { bootId: string; leaseOwner: string; generation: number; authorityRunId: string };
export type NativeRunnerCheckpointFenceOwner = Omit<NativeRunnerCheckpointOwner, "leaseOwner"> & { leaseOwner: string | null };

const CHECKPOINT_DEFLATE_MAGIC = Buffer.from([0x50, 0x43, 0x5a, 0x01]);
const MIN_CHECKPOINT_DEFLATE_BYTES = 128;
const MAX_CHECKPOINT_PART_PLAINTEXT_BYTES = 32 * 1024 * 1024;
const CHECKPOINT_COMPRESS_CONCURRENCY = 4;
const CHECKPOINT_DECOMPRESS_CONCURRENCY = 8;
const CHECKPOINT_WORKER_MAX_PARTS_PER_BATCH = 16;
const CHECKPOINT_WORKER_MAX_CHARS_PER_BATCH = 2 * 1024 * 1024;
const deflateRawAsync = promisify(deflateRaw);
const inflateRawAsync = promisify(inflateRaw);

function partitionCheckpointWork<T>(items: readonly T[], sizeOf: (item: T) => number): T[][] {
  if (items.length <= 1) return items.length === 1 ? [[items[0]!]] : [];
  const maxParts = Math.min(
    CHECKPOINT_WORKER_MAX_PARTS_PER_BATCH,
    Math.max(1, Math.ceil(items.length / CHECKPOINT_CRYPTO_WORKER_LIMIT)),
  );
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;
  for (const item of items) {
    const itemChars = sizeOf(item);
    if (
      current.length > 0
      && (current.length >= maxParts || currentChars + itemChars > CHECKPOINT_WORKER_MAX_CHARS_PER_BATCH)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += itemChars;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function hasDeflateMagic(raw: Buffer): boolean {
  return raw.length > CHECKPOINT_DEFLATE_MAGIC.length
    && raw[0] === CHECKPOINT_DEFLATE_MAGIC[0]
    && raw[1] === CHECKPOINT_DEFLATE_MAGIC[1]
    && raw[2] === CHECKPOINT_DEFLATE_MAGIC[2]
    && raw[3] === CHECKPOINT_DEFLATE_MAGIC[3];
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const laneCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: laneCount }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]!, index);
    }
  }));
  return results;
}

async function encodeCheckpointEnvelopeBytes(envelopeJson: string): Promise<Buffer> {
  const plain = Buffer.from(envelopeJson, "utf8");
  if (plain.length < MIN_CHECKPOINT_DEFLATE_BYTES) return plain;
  const deflated = await deflateRawAsync(plain);
  if (deflated.length + CHECKPOINT_DEFLATE_MAGIC.length >= plain.length) return plain;
  return Buffer.concat([CHECKPOINT_DEFLATE_MAGIC, deflated]);
}

async function decodeCheckpointEnvelopeBytes(raw: Buffer): Promise<string> {
  if (hasDeflateMagic(raw)) {
    const inflated = await inflateRawAsync(raw.subarray(CHECKPOINT_DEFLATE_MAGIC.length), {
      maxOutputLength: MAX_CHECKPOINT_PART_PLAINTEXT_BYTES,
    });
    return inflated.toString("utf8");
  }
  return raw.toString("utf8");
}

function decodeCheckpointHeaderEnvelopeBytesSync(raw: Buffer): string {
  if (hasDeflateMagic(raw)) {
    return inflateRawSync(raw.subarray(CHECKPOINT_DEFLATE_MAGIC.length), {
      maxOutputLength: 2 * NATIVE_CHECKPOINT_HEADER_INSPECTION_MAX_BYTES,
    }).toString("utf8");
  }
  return raw.toString("utf8");
}

function validateDecryptedEnvelope(binding: Binding, part: string, envelopeJson: string): string {
  const envelope = JSON.parse(envelopeJson);
  if (envelope.companyId !== binding.companyId || envelope.issueId !== binding.issueId
    || envelope.runId !== binding.runId || envelope.part !== part || typeof envelope.contents !== "string") {
    throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
  }
  return envelope.contents;
}

export async function encryptNativeRunnerCheckpointParts(binding: Binding, records: ReadonlyMap<string, string>) {
  if (!records.size) return [];
  const cipher = createLocalEncryptedCipher("write");
  const key = copyLocalEncryptedCipherKey(cipher);
  const entries = [...records];
  if (key) {
    const batches = partitionCheckpointWork(
      entries.map(([part, contents]) => ({ part, contents })),
      item => item.contents.length,
    );
    try {
      const results = await mapWithConcurrency(
        batches,
        CHECKPOINT_CRYPTO_WORKER_LIMIT,
        parts => encryptCheckpointPartsOffThread({
          key,
          binding,
          parts,
          minDeflateBytes: MIN_CHECKPOINT_DEFLATE_BYTES,
        }),
      );
      return results.flat();
    } finally {
      key.fill(0);
    }
  }
  return mapWithConcurrency(entries, CHECKPOINT_COMPRESS_CONCURRENCY, async ([part, contents]) => {
    const encoded = await encodeCheckpointEnvelopeBytes(
      JSON.stringify({ companyId: binding.companyId, issueId: binding.issueId, runId: binding.runId, part, contents }),
    );
    return {
      companyId: binding.companyId,
      issueId: binding.issueId,
      runId: binding.runId,
      part,
      material: cipher.encryptBytes(encoded),
    };
  });
}

function encryptParts(binding: Binding, records: ReadonlyMap<string, string>) {
  return encryptNativeRunnerCheckpointParts(binding, records);
}

export async function insertMigratedNativeRunnerCheckpoint(tx: CheckpointTransaction, binding: Binding, checkpoint: DurablePrpCheckpoint) {
  if (checkpoint.runId !== binding.runId) throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
  let batch: Awaited<ReturnType<typeof encryptParts>> = [];
  let batchBytes = 0;
  for (const part of await encryptParts(binding, checkpoint.records)) {
    const bytes = Buffer.byteLength(JSON.stringify(part));
    if (batch.length && (batch.length >= 64 || batchBytes + bytes > 512 * 1024)) {
      await tx.insert(nativeRunnerCheckpoints).values(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(part);
    batchBytes += bytes;
  }
  if (batch.length) await tx.insert(nativeRunnerCheckpoints).values(batch);
}

export async function decryptNativeRunnerCheckpointPart(
  cipher: ReturnType<typeof createLocalEncryptedCipher>,
  binding: Binding,
  part: string,
  material: Record<string, unknown>,
): Promise<string> {
  const key = copyLocalEncryptedCipherKey(cipher);
  if (key) {
    let job: ReturnType<typeof decryptCheckpointPartsOffThread>;
    try {
      job = decryptCheckpointPartsOffThread({
        key,
        binding,
        parts: [{ part, material }],
        maxOutputLength: MAX_CHECKPOINT_PART_PLAINTEXT_BYTES,
      });
    } finally {
      key.fill(0);
    }
    const [entry] = await job;
    return entry![1];
  }
  const envelopeJson = await decodeCheckpointEnvelopeBytes(cipher.decryptBytes(material));
  return validateDecryptedEnvelope(binding, part, envelopeJson);
}

export async function decryptNativeRunnerCheckpointParts(
  cipher: ReturnType<typeof createLocalEncryptedCipher>,
  binding: Binding,
  rows: ReadonlyArray<{ readonly part: string; readonly material: Record<string, unknown> }>,
): Promise<Map<string, string>> {
  if (rows.length === 0) return new Map();
  const key = copyLocalEncryptedCipherKey(cipher);
  if (key) {
    const batches = partitionCheckpointWork(
      rows,
      row => (typeof row.material?.ciphertext === "string" ? row.material.ciphertext.length : 0),
    );
    try {
      const results = await mapWithConcurrency(
        batches,
        CHECKPOINT_CRYPTO_WORKER_LIMIT,
        parts => decryptCheckpointPartsOffThread({
          key,
          binding,
          parts,
          maxOutputLength: MAX_CHECKPOINT_PART_PLAINTEXT_BYTES,
        }),
      );
      return new Map(results.flat());
    } finally {
      key.fill(0);
    }
  }
  const entries = await mapWithConcurrency(rows, CHECKPOINT_DECOMPRESS_CONCURRENCY, async row => [
    row.part,
    await decryptNativeRunnerCheckpointPart(cipher, binding, row.part, row.material),
  ] as const);
  return new Map(entries);
}

function decryptHeaderPartSync(
  cipher: ReturnType<typeof createLocalEncryptedCipher>,
  binding: Binding,
  material: Record<string, unknown>,
): string {
  const envelopeJson = decodeCheckpointHeaderEnvelopeBytesSync(cipher.decryptBytes(material));
  return validateDecryptedEnvelope(binding, "header", envelopeJson);
}

type CheckpointTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A dependent run-lock query can consume this CTE to preserve coordinator-first
 * lock order without adding a second database round trip. */
export function nativeRunnerCheckpointOwnerLock(tx: CheckpointTransaction, owner: NativeRunnerCheckpointFenceOwner) {
  return tx.$with("checkpoint_owner").as(tx.select({
    leaseOwner: nativeRunFinalizations.leaseOwner,
    leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
    resultId: nativeRunFinalizations.resultId,
    phase: nativeRunFinalizations.phase,
  }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, owner.companyId), eq(nativeRunFinalizations.issueId, owner.issueId),
    eq(nativeRunFinalizations.runId, owner.authorityRunId), eq(nativeRunFinalizations.controllerBootId, owner.bootId),
    eq(nativeRunFinalizations.controllerGeneration, owner.generation))).for("update"));
}

/** Locks the coordinator before callers lock a run. A caller that subsequently
 * waits for another lock must recheck the fence before writing. */
export async function lockNativeRunnerCheckpointOwner(
  tx: CheckpointTransaction, owner: NativeRunnerCheckpointFenceOwner,
) {
  // A locking CTE acquires ownership before the outer projection samples
  // wall time. Sampling in the locking SELECT can precede its lock wait.
  // Keep both steps in one statement without another database round trip.
  const locked = nativeRunnerCheckpointOwnerLock(tx, owner);
  const [row] = await tx.with(locked).select({ leaseOwner: locked.leaseOwner,
    leaseExpiresAt: locked.leaseExpiresAt, resultId: locked.resultId, phase: locked.phase, now: sql<Date>`clock_timestamp()`,
    xid: sql<string>`pg_current_xact_id()::text` }).from(locked);
  if (!row) throw nativeRunnerCheckpointError("native_runner_checkpoint_owner_lost");
  const { xid, ...owned } = row;
  primeDatabaseWorkTransactionId(tx, xid);
  return owned;
}

export async function validateNativeRunnerCheckpointOwner(
  tx: CheckpointTransaction, owner: NativeRunnerCheckpointFenceOwner,
  owned: Omit<Awaited<ReturnType<typeof lockNativeRunnerCheckpointOwner>>, "phase">, newWork: boolean,
): Promise<void> {
  const current = owned;
  const activeOwner = owner.leaseOwner !== null && current.leaseOwner === owner.leaseOwner
    && current.leaseExpiresAt !== null && current.leaseExpiresAt > new Date(owned.now);
  if (!activeOwner) {
    const [, [task]] = await Promise.all([
      assertNativeSourceCheckpointConsumer(tx, owner),
      tx.select({
        executionRunId: issues.executionRunId,
        successorRunId: nativeRunFinalizations.runId,
      })
        .from(issues)
        .leftJoin(nativeRunFinalizations, and(
          eq(nativeRunFinalizations.runId, issues.executionRunId),
          eq(nativeRunFinalizations.companyId, owner.companyId),
          eq(nativeRunFinalizations.issueId, owner.issueId),
          eq(nativeRunFinalizations.controllerBootId, owner.bootId),
          gt(nativeRunFinalizations.leaseExpiresAt, sql`clock_timestamp()`),
        ))
        .where(and(eq(issues.companyId, owner.companyId), eq(issues.id, owner.issueId))),
    ]);
    const successor = task?.executionRunId && task.executionRunId !== owner.runId && task.successorRunId
      ? { runId: task.successorRunId }
      : undefined;
    const [preparingSuccessor] = !successor && task?.executionRunId && task.executionRunId !== owner.runId
      ? await tx.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, task.executionRunId), eq(heartbeatRuns.companyId, owner.companyId),
          eq(heartbeatRuns.issueId, owner.issueId), eq(heartbeatRuns.runtimeMode, "legacy"),
          eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.executionStage, "preparing"),
          eq(heartbeatRuns.controllerBootId, legacyControllerBootId),
          gt(heartbeatRuns.controllerLeaseExpiresAt, sql`clock_timestamp()`),
          notExists(tx.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, heartbeatRuns.id))))) : [];
    const [waitingSuccessor] = !successor && !preparingSuccessor && task?.executionRunId && task.executionRunId !== owner.runId
      ? await tx.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, task.executionRunId), eq(heartbeatRuns.companyId, owner.companyId),
          eq(heartbeatRuns.issueId, owner.issueId), inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
          notExists(tx.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, heartbeatRuns.id))))) : [];
    const [unstartedSuccessor] = !successor && !preparingSuccessor && !waitingSuccessor && task?.executionRunId && task.executionRunId !== owner.runId
      ? await unstartedSuccessorOfOwner(tx, owner, task.executionRunId) : [];
    if (!current.resultId || newWork || !task
      || (task.executionRunId && task.executionRunId !== owner.runId && !successor && !preparingSuccessor && !waitingSuccessor && !unstartedSuccessor)) {
      throw nativeRunnerCheckpointError("native_runner_checkpoint_owner_lost");
    }
  }
}

class SuccessorCoordinatorCreated extends Error {}

async function lockSuccessorRows(tx: CheckpointTransaction, owner: NativeRunnerCheckpointFenceOwner, successorRunId: string) {
  const coordinatorRow = (db: CheckpointTransaction) => db.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
    .where(and(eq(nativeRunFinalizations.runId, successorRunId), eq(nativeRunFinalizations.companyId, owner.companyId)));
  for (let pass = 0; ; pass++) {
    try {
      return await tx.transaction(async locking => {
        const [coordinator] = await coordinatorRow(locking).for("share");
        const [run] = await locking.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, successorRunId), eq(heartbeatRuns.companyId, owner.companyId))).for("share");
        if (run && !coordinator && pass < 2 && (await coordinatorRow(locking)).length) throw new SuccessorCoordinatorCreated();
        return { coordinator, run };
      });
    } catch (error) {
      if (!(error instanceof SuccessorCoordinatorCreated)) throw error;
    }
  }
}

async function unstartedSuccessorOfOwner(tx: CheckpointTransaction, owner: NativeRunnerCheckpointFenceOwner, successorRunId: string) {
  const { coordinator, run } = await lockSuccessorRows(tx, owner, successorRunId);
  if (!run) return [];
  const resumeClaim = sql`${nativeRunFinalizations.recoveryHistory}->-1`;
  const waitsOnlyForOwner = (waiting: SQL) => sql`(coalesce(${waiting}, 'null'::jsonb) = 'null'::jsonb
    or (${waiting}->>'runId' = ${owner.runId} and ${waiting}->>'controllerBootId' = ${owner.bootId}))`;
  const noProcess = and(isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt));
  const preparing = and(isNull(nativeRunFinalizations.runId), eq(heartbeatRuns.runtimeMode, "legacy"),
    eq(heartbeatRuns.issueId, owner.issueId), eq(heartbeatRuns.executionStage, "preparing"), isNotNull(heartbeatRuns.controllerBootId),
    gt(heartbeatRuns.controllerLeaseExpiresAt, sql`clock_timestamp()`), noProcess);
  const admitted = and(eq(nativeRunFinalizations.companyId, owner.companyId), eq(nativeRunFinalizations.issueId, owner.issueId),
    eq(nativeRunFinalizations.attempt, 0), isNull(nativeRunFinalizations.resultId),
    eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.nativeIssueId, owner.issueId),
    sql`${heartbeatRuns.nativeSessionId} = (select source.native_session_id from heartbeat_runs source
      where source.id = ${owner.runId} and source.company_id = ${owner.companyId})`,
    or(noProcess, sql`${heartbeatRuns.runnerProfileJson}->>'inheritedProcessIdentityRunId' = ${owner.runId}`),
    or(
      and(eq(nativeRunFinalizations.phase, "observed"), isNull(nativeRunFinalizations.leaseOwner),
        isNull(nativeRunFinalizations.leaseExpiresAt), isNull(nativeRunFinalizations.failureCode),
        sql`jsonb_array_length(${nativeRunFinalizations.recoveryHistory}) = 0`),
      and(eq(nativeRunFinalizations.phase, "retryable_failure"),
        eq(nativeRunFinalizations.failureCode, NATIVE_RETAINED_OWNER_WAIT), isNull(nativeRunFinalizations.leaseOwner),
        waitsOnlyForOwner(sql`${nativeRunFinalizations.failureDetail}->'waitingForOwner'`)),
      and(eq(nativeRunFinalizations.phase, "observed"), isNotNull(nativeRunFinalizations.leaseOwner),
        gt(nativeRunFinalizations.leaseExpiresAt, sql`clock_timestamp()`),
        sql`${resumeClaim}->>'disposition' = ${SAME_RUN_RESUME_DISPOSITION}`,
        sql`${resumeClaim}->>'controllerBootId' = ${nativeRunFinalizations.controllerBootId}`,
        waitsOnlyForOwner(sql`${resumeClaim}->'evidence'->'waitingForOwner'`)),
    ));
  return tx.select({ runId: heartbeatRuns.id }).from(heartbeatRuns)
    .leftJoin(nativeRunFinalizations, eq(nativeRunFinalizations.runId, heartbeatRuns.id)).where(and(
      eq(heartbeatRuns.id, successorRunId), eq(heartbeatRuns.companyId, owner.companyId), eq(heartbeatRuns.status, "running"),
      notExists(tx.select({ runId: nativeRunnerCheckpoints.runId }).from(nativeRunnerCheckpoints).where(and(
        eq(nativeRunnerCheckpoints.companyId, owner.companyId), eq(nativeRunnerCheckpoints.runId, successorRunId)))),
      notExists(tx.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
        eq(heartbeatRunEvents.companyId, owner.companyId), eq(heartbeatRunEvents.runId, successorRunId),
        isNull(heartbeatRunEvents.sourceEventId), inArray(heartbeatRunEvents.eventType, [...OWN_PROCESS_START_EVENT_TYPES])))),
      coordinator ? admitted : preparing,
    ));
}

export async function assertNativeRunnerCheckpointOwner(tx: CheckpointTransaction, owner: NativeRunnerCheckpointOwner, newWork: boolean) {
  const locked = await lockNativeRunnerCheckpointOwner(tx, owner);
  await validateNativeRunnerCheckpointOwner(tx, owner, locked, newWork);
}

const ACTIVE_OWNER_CHECKPOINT_SAVE_SQL = `
  with locked_owner as (
    select lease_expires_at, controller_generation, lease_owner from native_run_finalizations
    where company_id = $1::uuid and issue_id = $2::uuid and run_id = $3::uuid and controller_boot_id = $4::text
      and ($5::integer is null or controller_generation = $5::integer)
      and ($6::text is null or lease_owner = $6::text)
      and lease_owner is not null
    for update
  ), owner as (
    select controller_generation, lease_owner from locked_owner where lease_expires_at > clock_timestamp()
  ), header as (
    select material from "native_runner_checkpoints"
    where $10::boolean and (select count(*) from owner) = 1
      and company_id = $1::uuid and run_id = $3::uuid and part = 'header'
    for update
  ), admitted as (
    select 1 from owner
    where not exists (
      select 1 from header where material ->> 'schema' like 'paperclip.native-runner-checkpoint-retirement.%'
    ) and ($11::uuid is null or exists (
      select 1 from heartbeat_runs prior
      where prior.id = $11::uuid and prior.company_id = $1::uuid and prior.native_issue_id = $2::uuid
        and prior.native_session_id = $12::uuid
    ))
  ), removed as (
    delete from "native_runner_checkpoints"
    where $8::jsonb <> '[]'::jsonb and (select count(*) from admitted) = 1 and company_id = $1::uuid and run_id = $3::uuid
      and part = any(array(select jsonb_array_elements_text($8::jsonb)))
  ), cleared as (
    delete from "native_runner_checkpoints"
    where $9::boolean and (select count(*) from admitted) = 1 and company_id = $1::uuid and run_id = $3::uuid
      and part <> all(array(select value ->> 'part' from jsonb_array_elements($7::jsonb)))
  ), written as (
    insert into "native_runner_checkpoints" (company_id, issue_id, run_id, part, material)
    select $1::uuid, $2::uuid, $3::uuid, part.value ->> 'part', part.value -> 'material'
    from admitted cross join jsonb_array_elements($7::jsonb) as part(value)
    on conflict (run_id, part) do update set material = excluded.material, updated_at = now()
    returning 1
  ), notified as (
    select pg_notify($13::text, payload) from admitted cross join jsonb_array_elements_text($14::jsonb) as notification(payload)
  )
  select (select count(*)::int from owner) as owned, (select count(*)::int from admitted) as admitted,
    (select count(*)::int from written) as written, (select count(*)::int from notified) as notified,
    (select controller_generation from owner limit 1) as resolved_generation,
    (select lease_owner from owner limit 1) as resolved_lease_owner`;

const localWrittenUpgradeHeaders = new Map<string, {
  headerCiphertext: string;
  runnerInstanceId: string;
  normalizedSessionId: string;
}>();
const MAX_LOCAL_WRITTEN_UPGRADE_HEADERS = 512;

function recordLocalUpgradeHeader(
  owner: NativeRunnerCheckpointOwner,
  checkpoint: DurablePrpCheckpoint,
  changed: ReadonlyArray<{ part: string; material: Record<string, unknown> }>,
): void {
  const key = `${owner.companyId}:${owner.issueId}:${owner.runId}`;
  if (checkpoint.removedRecords.includes("header") && !checkpoint.changedRecords.has("header")) {
    localWrittenUpgradeHeaders.delete(key);
    return;
  }
  const headerEntry = changed.find((entry) => entry.part === "header");
  const headerCiphertext = typeof headerEntry?.material?.ciphertext === "string"
    ? headerEntry.material.ciphertext
    : localWrittenUpgradeHeaders.get(key)?.headerCiphertext ?? null;
  if (!headerCiphertext) return;
  if (localWrittenUpgradeHeaders.size >= MAX_LOCAL_WRITTEN_UPGRADE_HEADERS && !localWrittenUpgradeHeaders.has(key)) {
    const oldest = localWrittenUpgradeHeaders.keys().next().value;
    if (oldest !== undefined) localWrittenUpgradeHeaders.delete(oldest);
  }
  localWrittenUpgradeHeaders.set(key, {
    headerCiphertext,
    runnerInstanceId: checkpoint.recoveryEvidence.runnerInstanceId,
    normalizedSessionId: checkpoint.recoveryEvidence.normalizedSessionId,
  });
}

export function readLocalWrittenUpgradeHeader(binding: Binding): {
  headerCiphertext: string;
  runnerInstanceId: string;
  normalizedSessionId: string;
} | null {
  return localWrittenUpgradeHeaders.get(`${binding.companyId}:${binding.issueId}:${binding.runId}`) ?? null;
}

export function clearLocalWrittenUpgradeHeader(binding: Binding): void {
  localWrittenUpgradeHeaders.delete(`${binding.companyId}:${binding.issueId}:${binding.runId}`);
}

export function nativeRunnerCheckpointWriter(
  db: Db,
  initialOwner: Omit<NativeRunnerCheckpointOwner, "generation" | "leaseOwner"> & {
    generation: number | null;
    leaseOwner: string | null;
  },
  options?: {
    resolveOwner?: () => Promise<{ generation: number; leaseOwner: string }>;
    onPinnedOwner?: (resolved: { generation: number; leaseOwner: string }) => void;
  },
) {
  const persistenceDb = checkpointDb(db);
  const mutableOwner = { ...initialOwner };
  let previousWork = new Set<string>();
  let leaseExpiredOrSettled = false;
  return async (checkpoint: DurablePrpCheckpoint): Promise<void> => {
    if (checkpoint.runId !== mutableOwner.runId) throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
    const changed = await encryptParts(mutableOwner, checkpoint.changedRecords);
    const hasNewWork = checkpoint.workCommandIds.some(id => !previousWork.has(id));
    const touchesHeader = checkpoint.reset || checkpoint.changedRecords.has("header") || checkpoint.removedRecords.includes("header");
    const routine = !touchesHeader && checkpoint.removedRecords.length === 0 && !checkpoint.predecessor;
    if (!leaseExpiredOrSettled && changed.length > 0 && mutableOwner.runId === mutableOwner.authorityRunId) {
      const recovery = { companyId: mutableOwner.companyId, runId: mutableOwner.runId };
      try {
        const [saved] = await persistenceDb.$client.unsafe<{
          owned: number;
          admitted: number;
          written: number;
          resolved_generation: number | null;
          resolved_lease_owner: string | null;
        }[]>(
          ACTIVE_OWNER_CHECKPOINT_SAVE_SQL, [
            mutableOwner.companyId, mutableOwner.issueId, mutableOwner.runId, mutableOwner.bootId,
            mutableOwner.generation === null ? null : String(mutableOwner.generation),
            mutableOwner.leaseOwner,
            JSON.stringify(changed.map(part => ({ part: part.part, material: part.material }))),
            JSON.stringify(checkpoint.removedRecords), checkpoint.reset, touchesHeader,
            checkpoint.predecessor?.runId ?? null, checkpoint.predecessor?.normalizedSessionId ?? null,
            DATABASE_WORK_CHANNEL, JSON.stringify(routine ? [] : liveRunRecoveryCommitNotifications(persistenceDb, recovery))]);
        if (saved?.admitted === 1 && saved.written === changed.length) {
          if ((mutableOwner.generation === null || mutableOwner.leaseOwner === null) && saved.resolved_generation !== null && saved.resolved_lease_owner) {
            mutableOwner.generation = saved.resolved_generation;
            mutableOwner.leaseOwner = saved.resolved_lease_owner;
            options?.onPinnedOwner?.({ generation: saved.resolved_generation, leaseOwner: saved.resolved_lease_owner });
          }
          previousWork = new Set(checkpoint.workCommandIds);
          recordLocalUpgradeHeader(mutableOwner as NativeRunnerCheckpointOwner, checkpoint, changed);
          return;
        }
        if (saved?.owned !== 1) leaseExpiredOrSettled = true;
      } finally {
        if (!routine) publishLiveRunRecoverySettled(persistenceDb, recovery);
      }
    }
    if (mutableOwner.generation === null || mutableOwner.leaseOwner === null) {
      const resolved = await options?.resolveOwner?.();
      if (!resolved?.leaseOwner) throw nativeRunnerCheckpointError("native_runner_checkpoint_owner_lost");
      mutableOwner.generation = resolved.generation;
      mutableOwner.leaseOwner = resolved.leaseOwner;
      options?.onPinnedOwner?.(resolved);
    }
    const owner = mutableOwner as NativeRunnerCheckpointOwner;
    await persistenceDb.transaction(async tx => {
      if (owner.runId !== owner.authorityRunId) {
        await lockSourceRecoveryCoordinators(tx, owner.companyId, [owner.runId, owner.authorityRunId]);
        await assertNativeSourceCheckpointConsumer(tx, owner, checkpoint);
      }
      const locked = await lockNativeRunnerCheckpointOwner(tx, owner);
      const activeOwner = owner.leaseOwner !== null && locked.leaseOwner === owner.leaseOwner
        && locked.leaseExpiresAt !== null && locked.leaseExpiresAt > new Date(locked.now);
      leaseExpiredOrSettled = !activeOwner;
      let notifiedRecovery = false;
      const notifyRecoveryOnce = async () => {
        if (notifiedRecovery) return;
        notifiedRecovery = true;
        await notifyLiveRunRecovery(tx, { companyId: owner.companyId, runId: owner.runId });
      };
      const canUsePostLockFastSave = changed.length > 0 && !checkpoint.reset && checkpoint.removedRecords.length === 0
        && !checkpoint.predecessor && owner.runId === owner.authorityRunId;
      if (canUsePostLockFastSave && !activeOwner && !hasNewWork && locked.resultId !== null) {
        await notifyRecoveryOnce();
        const payload = JSON.stringify(changed.map(part => ({ part: part.part, material: part.material })));
        const [saved] = await tx.execute<{ admitted: number; written: number }>(sql`
          with admitted as (
            select 1
            where not exists (
              select 1 from environment_leases el
              where el.company_id = ${owner.companyId}::uuid and el.heartbeat_run_id = ${owner.runId}::uuid
                and el.metadata->'portableTaskSuccessor' is not null
            )
            and exists (
              select 1 from issues i
              where i.company_id = ${owner.companyId}::uuid and i.id = ${owner.issueId}::uuid
                and (
                  i.execution_run_id is null
                  or i.execution_run_id = ${owner.runId}::uuid
                  or exists (
                    select 1 from native_run_finalizations s
                    where s.run_id = i.execution_run_id and s.company_id = ${owner.companyId}::uuid
                      and s.issue_id = ${owner.issueId}::uuid and s.controller_boot_id = ${owner.bootId}::text
                      and s.lease_expires_at > clock_timestamp()
                  )
                )
            )
          ), written as (
            insert into "native_runner_checkpoints" (company_id, issue_id, run_id, part, material)
            select ${owner.companyId}::uuid, ${owner.issueId}::uuid, ${owner.runId}::uuid,
              part.value ->> 'part', part.value -> 'material'
            from admitted cross join jsonb_array_elements(${payload}::jsonb) as part(value)
            on conflict (run_id, part) do update
              set material = excluded.material, updated_at = now()
              where coalesce("native_runner_checkpoints".material->>'schema', '') not like 'paperclip.native-runner-checkpoint-retirement.%'
            returning 1
          )
          select (select count(*)::int from admitted) as admitted, (select count(*)::int from written) as written`);
        if (saved?.admitted === 1) {
          if (saved.written === changed.length) return;
          const [header] = await tx.select({ material: nativeRunnerCheckpoints.material }).from(nativeRunnerCheckpoints).where(and(
            eq(nativeRunnerCheckpoints.companyId, owner.companyId), eq(nativeRunnerCheckpoints.runId, owner.runId),
            eq(nativeRunnerCheckpoints.part, "header"))).limit(1);
          if (header && readNativeCheckpointRetirement(header.material, owner)) throw nativeRunnerCheckpointError("native_runner_checkpoint_retired");
          throw nativeRunnerCheckpointError("native_runner_checkpoint_retired");
        }
      }
      await validateNativeRunnerCheckpointOwner(tx, owner, locked, hasNewWork);
      if (checkpoint.reset || checkpoint.changedRecords.has("header") || checkpoint.removedRecords.includes("header")) {
        const [header] = await tx.select({ material: nativeRunnerCheckpoints.material }).from(nativeRunnerCheckpoints).where(and(
          eq(nativeRunnerCheckpoints.companyId, owner.companyId), eq(nativeRunnerCheckpoints.runId, owner.runId),
          eq(nativeRunnerCheckpoints.part, "header"))).for("share").limit(1);
        if (header && readNativeCheckpointRetirement(header.material, owner)) throw nativeRunnerCheckpointError("native_runner_checkpoint_retired");
      }
      if (checkpoint.predecessor) {
        const [prior] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, checkpoint.predecessor.runId), eq(heartbeatRuns.companyId, owner.companyId),
          eq(heartbeatRuns.nativeIssueId, owner.issueId),
          eq(heartbeatRuns.nativeSessionId, checkpoint.predecessor.normalizedSessionId)));
        if (!prior) throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
      }
      await notifyRecoveryOnce();
      if (checkpoint.reset) await tx.delete(nativeRunnerCheckpoints).where(and(
        eq(nativeRunnerCheckpoints.companyId, owner.companyId), eq(nativeRunnerCheckpoints.runId, owner.runId)));
      else if (checkpoint.removedRecords.length) await tx.delete(nativeRunnerCheckpoints).where(and(
        eq(nativeRunnerCheckpoints.companyId, owner.companyId), eq(nativeRunnerCheckpoints.runId, owner.runId),
        inArray(nativeRunnerCheckpoints.part, [...checkpoint.removedRecords])));
      if (changed.length) await tx.insert(nativeRunnerCheckpoints).values(changed)
        .onConflictDoUpdate({ target: [nativeRunnerCheckpoints.runId, nativeRunnerCheckpoints.part],
          set: { material: sql`excluded.material`, updatedAt: sql`now()` } });
    });
    previousWork = new Set(checkpoint.workCommandIds);
    recordLocalUpgradeHeader(owner, checkpoint, changed);
  };
}

const authorities = new WeakMap<DurablePrpControlPlane, Map<string, { fence: string; write: ReturnType<typeof nativeRunnerCheckpointWriter> }>>();
const pendingAuthorityRegistrations = new WeakMap<DurablePrpControlPlane, Map<string, Promise<void>>>();

export function nativeRunnerCheckpointPersistence(db: Db, bootId: string, authorityRunId: string | (() => string),
  detach: (runIds: readonly string[], leaseOwner?: string) => Promise<unknown>) {
  return { db, bootId, authorityRunId, onFailure: async (runId: string, leaseOwner: string) => {
    try { await detach([runId], leaseOwner); }
    finally {
      await db.update(nativeRunFinalizations).set({ leaseExpiresAt: sql`clock_timestamp()` })
        .where(and(eq(nativeRunFinalizations.runId, runId), eq(nativeRunFinalizations.controllerBootId, bootId), eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          isNull(nativeRunFinalizations.resultId)));
    }
  } };
}

/** Attachment identity owns the stored records; current business authority owns
 * the write lease. They differ when a completed warm session is recovered. */
export function nativeRunnerCheckpointRegistration(input: Omit<Parameters<typeof registerNativeRunnerCheckpoint>[0], "authority">) {
  return (authority: DurablePrpControlPlane, identity?: { runId: string }) => registerNativeRunnerCheckpoint({
    ...input, authority, binding: { ...input.binding, runId: identity?.runId ?? input.binding.runId },
  });
}

export async function registerNativeRunnerCheckpoint(input: {
  db: Db; binding: Binding; bootId: string; authority: DurablePrpControlPlane;
  authorityRunId?: string | (() => string);
  onFailure?: (runId: string, leaseOwner: string) => Promise<void>;
}): Promise<void> {
  const authorityRunId = typeof input.authorityRunId === "function"
    ? input.authorityRunId() : input.authorityRunId ?? input.binding.runId;
  let writers = authorities.get(input.authority);
  let pendingByRun = pendingAuthorityRegistrations.get(input.authority);
  if (!pendingByRun) {
    pendingByRun = new Map();
    pendingAuthorityRegistrations.set(input.authority, pendingByRun);
  }
  if (!writers) {
    writers = new Map();
    const boundWriters = writers;
    const boundPending = pendingByRun;
    input.authority.setCheckpointPersistence(async snapshot => {
      let writer = boundWriters.get(snapshot.runId);
      if (!writer) {
        const pending = boundPending.get(snapshot.runId);
        if (pending) {
          await pending.catch(() => undefined);
          writer = boundWriters.get(snapshot.runId);
        }
      }
      if (!writer) throw nativeRunnerCheckpointError("native_runner_checkpoint_owner_lost");
      await writer.write(snapshot);
    });
    authorities.set(input.authority, writers);
  }
  const boundWriters = writers;
  const boundPending = pendingByRun;
  let pinnedFromSave: { generation: number; leaseOwner: string } | null = null;
  let provisionalEntry: { fence: string; write: ReturnType<typeof nativeRunnerCheckpointWriter> } | null = null;
  let ownerLookupPromise: Promise<{ generation: number; leaseOwner: string }> | null = null;
  const lookupOwner = () => {
    if (pinnedFromSave) return Promise.resolve(pinnedFromSave);
    if (!ownerLookupPromise) {
      ownerLookupPromise = (async () => {
        const [owner] = await input.db.select().from(nativeRunFinalizations).where(and(
          eq(nativeRunFinalizations.companyId, input.binding.companyId),
          eq(nativeRunFinalizations.issueId, input.binding.issueId),
          eq(nativeRunFinalizations.runId, authorityRunId),
          eq(nativeRunFinalizations.controllerBootId, input.bootId),
          gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`)));
        if (!owner?.leaseOwner) throw nativeRunnerCheckpointError("native_runner_checkpoint_owner_lost");
        const resolved = { generation: owner.controllerGeneration, leaseOwner: owner.leaseOwner };
        pinnedFromSave ??= resolved;
        return resolved;
      })();
    }
    return ownerLookupPromise;
  };
  if (authorityRunId === input.binding.runId && !boundWriters.has(input.binding.runId)) {
    const provisionalWrite = nativeRunnerCheckpointWriter(
      input.db,
      { ...input.binding, authorityRunId, bootId: input.bootId, generation: null, leaseOwner: null },
      {
        resolveOwner: lookupOwner,
        onPinnedOwner: (resolved) => {
          pinnedFromSave = resolved;
          if (provisionalEntry && boundWriters.get(input.binding.runId) === provisionalEntry) {
            provisionalEntry.fence = JSON.stringify([authorityRunId, input.bootId, resolved.generation, resolved.leaseOwner]);
          }
        },
      },
    );
    provisionalEntry = {
      fence: JSON.stringify([authorityRunId, input.bootId, "provisional"]),
      write: async (checkpoint) => {
        try {
          await provisionalWrite(checkpoint);
        } catch (error) {
          if (pinnedFromSave?.leaseOwner) {
            void input.onFailure?.(authorityRunId, pinnedFromSave.leaseOwner).catch(() => undefined);
          }
          throw error;
        }
      },
    };
    boundWriters.set(input.binding.runId, provisionalEntry);
  }
  const registrationWork = (async () => {
    try {
      const resolved = await lookupOwner();
      const fence = JSON.stringify([authorityRunId, input.bootId, resolved.generation, resolved.leaseOwner]);
      if (provisionalEntry && boundWriters.get(input.binding.runId) === provisionalEntry) {
        provisionalEntry.fence = fence;
        return;
      }
      if (boundWriters.get(input.binding.runId)?.fence !== fence) {
        const write = nativeRunnerCheckpointWriter(input.db, {
          ...input.binding, authorityRunId, bootId: input.bootId, generation: resolved.generation, leaseOwner: resolved.leaseOwner,
        });
        boundWriters.set(input.binding.runId, { fence, write: async checkpoint => {
          try { await write(checkpoint); }
          catch (error) {
            void input.onFailure?.(authorityRunId, resolved.leaseOwner).catch(() => undefined);
            throw error;
          }
        } });
      }
    } catch (error) {
      if (provisionalEntry && boundWriters.get(input.binding.runId) === provisionalEntry) {
        boundWriters.delete(input.binding.runId);
      }
      throw error;
    }
  })();
  boundPending.set(input.binding.runId, registrationWork);
  try {
    await registrationWork;
  } finally {
    if (boundPending.get(input.binding.runId) === registrationWork) {
      boundPending.delete(input.binding.runId);
    }
  }
  if (input.authority.store.state.identity.runId === input.binding.runId) {
    await input.authority.flushCheckpoint();
  }
}

/** Exact-run bounded metadata read; never loads command/event payload records. */
export async function loadNativeRunnerCheckpointHeader(db: Pick<Db, "select">, binding: Binding): Promise<string | null> {
  const [row] = await db.select({ material: nativeRunnerCheckpoints.material }).from(nativeRunnerCheckpoints).where(and(
    eq(nativeRunnerCheckpoints.companyId, binding.companyId), eq(nativeRunnerCheckpoints.issueId, binding.issueId),
    eq(nativeRunnerCheckpoints.runId, binding.runId), eq(nativeRunnerCheckpoints.part, "header"))).limit(1);
  if (!row) return null;
  if (readNativeCheckpointRetirement(row.material, binding)) throw nativeRunnerCheckpointError("native_runner_checkpoint_retired");
  try { return await decryptNativeRunnerCheckpointPart(createLocalEncryptedCipher("read"), binding, "header", row.material); }
  catch { return null; }
}

export async function loadNativeRunnerCheckpoint(db: Pick<Db, "select">, binding: Binding): Promise<DurablePrpCheckpoint | null> {
  const rows = await db.select().from(nativeRunnerCheckpoints).where(and(
    eq(nativeRunnerCheckpoints.companyId, binding.companyId), eq(nativeRunnerCheckpoints.issueId, binding.issueId),
    eq(nativeRunnerCheckpoints.runId, binding.runId)));
  if (!rows.length) return null;
  const header = rows.find(row => row.part === "header");
  if (header && readNativeCheckpointRetirement(header.material, binding)) throw nativeRunnerCheckpointError("native_runner_checkpoint_retired");
  const cipher = createLocalEncryptedCipher("read");
  const parts = await decryptNativeRunnerCheckpointParts(cipher, binding, rows);
  const checkpoint = decodeDurablePrpCheckpoint(parts);
  if (checkpoint.runId !== binding.runId) throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
  return checkpoint;
}

export async function loadNativeUnclaimedBootstrapCheckpoint(
  db: Pick<Db, "select">, binding: Binding, identity: DurableRecoveryIdentity,
) {
  try {
    if (binding.runId !== identity.runId) return null;
    const rows = await db.select().from(nativeRunnerCheckpoints).where(and(
      eq(nativeRunnerCheckpoints.companyId, binding.companyId), eq(nativeRunnerCheckpoints.issueId, binding.issueId),
      eq(nativeRunnerCheckpoints.runId, binding.runId))).limit(6);
    const expectedRows = 4 + (rows.some(row => row.part === "run-attach-template") ? 1 : 0);
    if (rows.length !== expectedRows || rows.reduce((bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row.material)), 0)
      > 2 * NATIVE_CHECKPOINT_INSPECTION_TOTAL_MAX_BYTES) return null;
    const cipher = createLocalEncryptedCipher("read");
    const records = await decryptNativeRunnerCheckpointParts(cipher, binding, rows);
    return inspectUnclaimedBootstrapCheckpoint(records, identity);
  } catch { return null; }
}

export async function nativeRunnerNeverAuthenticated(
  db: Pick<Db, "select">, binding: Binding,
  identity: Pick<DurableRecoveryIdentity, "runId" | "normalizedSessionId" | "runnerInstanceId">,
  options?: { allowContinuationRotation?: boolean },
): Promise<boolean> {
  try {
    if (binding.runId !== identity.runId) return false;
    const rows = await db.select().from(nativeRunnerCheckpoints).where(and(
      eq(nativeRunnerCheckpoints.companyId, binding.companyId), eq(nativeRunnerCheckpoints.issueId, binding.issueId),
      eq(nativeRunnerCheckpoints.runId, binding.runId))).limit(MAX_BOOTSTRAP_CHECKPOINT_COMMANDS + 4);
    const extraParts = rows.some(row => row.part === "run-attach-template") ? 1 : 0;
    const minRows = (options?.allowContinuationRotation ? 2 : 4) + extraParts;
    if (rows.length < minRows || rows.length > MAX_BOOTSTRAP_CHECKPOINT_COMMANDS + 2 + extraParts
      || rows.reduce((bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row.material)), 0)
        > 2 * NATIVE_CHECKPOINT_INSPECTION_TOTAL_MAX_BYTES) return false;
    const cipher = createLocalEncryptedCipher("read");
    const records = await decryptNativeRunnerCheckpointParts(cipher, binding, rows);
    return inspectUnauthenticatedBootstrapCheckpoint(records, identity)
      || (options?.allowContinuationRotation === true && inspectUnauthenticatedContinuationCheckpoint(records, identity));
  } catch { return false; }
}

const BOOTSTRAP_CHECKPOINT_PARTS = new Set(["header", "cursor", "run-attach-template"]);
const MAX_BOOTSTRAP_CHECKPOINT_COMMANDS = 8;
/** Session-open events are few; a longer journal is never a bootstrap. */
const MAX_BOOTSTRAP_CHECKPOINT_EVENTS = 16;

export type NativeRemoteBootstrapProof = "bootstrap_incomplete" | "session_opened_without_turn";

/**
 * A remote runner's controller state lives only in this checkpoint, and every
 * command is written here before the controller sends it. Once the previous
 * controller's lease has expired, the checkpoint is therefore a complete record
 * of what reached the sandbox runner. Returns which proof holds:
 * `bootstrap_incomplete` when it holds only run.prepare and an unfinished
 * session.open with no committed or acknowledged event, or
 * `session_opened_without_turn` when session.open completed and every committed
 * event is a session-open event. Either way no provider turn can exist. The
 * sandbox runner journal is not on this host; the proof uses the controller
 * record alone, as for a local root whose runner never journaled.
 */
export async function nativeRunnerCheckpointRemoteBootstrapProof(
  db: Pick<Db, "select">, binding: Binding, expected: { runnerInstanceId: string; normalizedSessionId: string },
): Promise<NativeRemoteBootstrapProof | null> {
  const evidence = await nativeRunnerCheckpointRemoteBootstrapEvidence(db, binding, expected.normalizedSessionId);
  return evidence?.runnerInstanceId === expected.runnerInstanceId ? evidence.proof : null;
}

/**
 * The same proof, with the runner instance the checkpoint names. A caller that
 * must hold the proof across a new controller's registration reads it first.
 */
export async function nativeRunnerCheckpointRemoteBootstrapEvidence(
  db: Pick<Db, "select">, binding: Binding, normalizedSessionId: string,
): Promise<{ proof: NativeRemoteBootstrapProof; runnerInstanceId: string } | null> {
  const saved = await readBootstrapControllerState(db, binding, normalizedSessionId);
  if (!saved) return null;
  if (runnerdStateIsIncompleteBootstrap(saved.state)) return { proof: "bootstrap_incomplete", runnerInstanceId: saved.runnerInstanceId };
  return runnerdStateHasNoProviderTurn(saved.state)
    ? { proof: "session_opened_without_turn", runnerInstanceId: saved.runnerInstanceId } : null;
}

export async function nativeRunnerCheckpointNeverOpened(
  db: Pick<Db, "select">, binding: Binding, expected: { runnerInstanceId: string; normalizedSessionId: string },
): Promise<boolean> {
  const saved = await readBootstrapControllerState(db, binding, expected.normalizedSessionId);
  const deliveries = saved?.state.commandDeliveryCounts;
  return saved !== null && (saved.state.commands as unknown[]).length === 2
    && typeof deliveries === "object" && deliveries !== null && Object.keys(deliveries).length === 0
    && await nativeRunnerNeverAuthenticated(db, binding, { runId: binding.runId, ...expected });
}

async function readBootstrapControllerState(
  db: Pick<Db, "select">, binding: Binding, normalizedSessionId: string,
): Promise<{ state: Record<string, unknown>; runnerInstanceId: string } | null> {
  try {
    const limit = BOOTSTRAP_CHECKPOINT_PARTS.size + MAX_BOOTSTRAP_CHECKPOINT_COMMANDS + MAX_BOOTSTRAP_CHECKPOINT_EVENTS;
    const parts = await db.select({ part: nativeRunnerCheckpoints.part }).from(nativeRunnerCheckpoints).where(and(
      eq(nativeRunnerCheckpoints.companyId, binding.companyId), eq(nativeRunnerCheckpoints.issueId, binding.issueId),
      eq(nativeRunnerCheckpoints.runId, binding.runId))).limit(limit + 1);
    const eventParts = parts.map(row => row.part).filter(part => /^event:\d+$/.test(part));
    const commandParts = parts.map(row => row.part).filter(part => /^command:\d+$/.test(part));
    if (!parts.length || parts.length > limit || eventParts.length > MAX_BOOTSTRAP_CHECKPOINT_EVENTS
      || commandParts.length > MAX_BOOTSTRAP_CHECKPOINT_COMMANDS
      || parts.some(row => !BOOTSTRAP_CHECKPOINT_PARTS.has(row.part) && !/^(?:event|command):\d+$/.test(row.part))) return null;
    const checkpoint = await loadNativeRunnerCheckpoint(db, binding);
    if (!checkpoint || checkpoint.predecessor !== null
      || checkpoint.recoveryEvidence.normalizedSessionId !== normalizedSessionId) return null;
    const runnerInstanceId = checkpoint.recoveryEvidence.runnerInstanceId;
    // The decoder above validated these canonical v2 records. Rebuild the
    // controller state in memory without writing files under recovery locks.
    const read = (part: string) => {
      const value = checkpoint.records.get(part);
      return value === undefined ? undefined : JSON.parse(value) as Record<string, unknown>;
    };
    const header = read("header");
    const cursor = read("cursor");
    const attachTemplate = read("run-attach-template");
    if (header?.schema !== "paperclip.runner.controller-checkpoint.v2" || !cursor
      || cursor.commandCount !== commandParts.length) return null;
    const state: Record<string, unknown> = {
      ...(header.state as Record<string, unknown>),
      ...(attachTemplate !== undefined ? { runAttachTemplate: attachTemplate } : {}),
      ackedSourceSeq: cursor.ackedSourceSeq,
      replayDeliveries: cursor.replayDeliveries,
      commands: commandParts.map(part => Number(part.slice("command:".length))).sort((a, b) => a - b)
        .map(seq => read(`command:${seq}`)),
      committedEvents: eventParts.map(part => Number(part.slice("event:".length))).sort((a, b) => a - b)
        .map(seq => read(`event:${seq}`)),
    };
    if ((state.identity as { runId?: unknown } | undefined)?.runId !== binding.runId) return null;
    return { state, runnerInstanceId };
  } catch {
    return null;
  }
}

export async function restoreNativeRunnerCheckpoint(db: Db, binding: Binding, root: string, normalizedSessionId?: string) {
  const checkpoint = await loadNativeRunnerCheckpoint(db, binding);
  if (!checkpoint) return null;
  if (normalizedSessionId !== undefined && checkpoint.recoveryEvidence.normalizedSessionId !== normalizedSessionId) {
    throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
  }
  checkpoint.restoreSessionDirectory(root);
  return checkpoint;
}

export async function hasNativeRunnerCheckpoint(db: Pick<Db, "select">, binding: Binding): Promise<boolean> {
  const [row] = await db.select({ runId: nativeRunnerCheckpoints.runId }).from(nativeRunnerCheckpoints).where(and(
    eq(nativeRunnerCheckpoints.companyId, binding.companyId), eq(nativeRunnerCheckpoints.issueId, binding.issueId),
    eq(nativeRunnerCheckpoints.runId, binding.runId))).limit(1);
  return row !== undefined;
}

/** Recovery history dispositions of a restart claim that took a run over. */
const NATIVE_RESTART_CLAIM_DISPOSITIONS = ["reattach_existing_runner", "reattach_remote_runner",
  "resume_dead_runner", "bootstrap_incomplete"] as const;

export async function listExpiredNativeRunnerAuthorities(db: Db, now: Date, runIds: string[]): Promise<string[]> {
  if (!runIds.length) return [];
  // The caller supplies the finite expired active-run inventory. Return all of
  // it: a blocked owner's unchanged row must not starve later recoverable runs.
  const rows = await db.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, nativeRunFinalizations.runId))
    .where(and(inArray(nativeRunFinalizations.runId, runIds),
      eq(heartbeatRuns.status, "running"), eq(nativeRunFinalizations.phase, "observed"),
      isNull(nativeRunFinalizations.resultId),
      or(isNull(nativeRunFinalizations.leaseExpiresAt), lte(nativeRunFinalizations.leaseExpiresAt, now)),
      or(exists(db.select({ runId: nativeRunnerCheckpoints.runId }).from(nativeRunnerCheckpoints).where(and(
        eq(nativeRunnerCheckpoints.runId, nativeRunFinalizations.runId),
        eq(nativeRunnerCheckpoints.issueId, nativeRunFinalizations.issueId),
        eq(nativeRunnerCheckpoints.companyId, nativeRunFinalizations.companyId)))),
        and(sql`${heartbeatRuns.runnerProfileJson}->'nativePreparationFencingVersion' = ${JSON.stringify(NATIVE_PREPARATION_FENCING_VERSION)}::jsonb`,
          isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt)),
        // A graceful shutdown handed this run to the next controller. That
        // handoff exists before any checkpoint (for example, a run stopped
        // just after its claim), and a follow-up may carry its predecessor's
        // Runner identity. Without it nothing but a later server boot would
        // look at the run again. The restart claim still proves the takeover.
        // It stays eligible through ownership waits (the departing server may
        // still be alive at the first look) until a claim follows the handoff.
        and(inArray(nativeRunFinalizations.recoveryState, ["awaiting_runner_reattach", "awaiting_evidence"]),
          sql`exists (select 1 from jsonb_array_elements(coalesce(${nativeRunFinalizations.recoveryHistory}, '[]'::jsonb))
            with ordinality as handoff(item, ordinal)
            where handoff.item ->> 'disposition' = 'restart_suspended'
              and not exists (select 1 from jsonb_array_elements(${nativeRunFinalizations.recoveryHistory})
                with ordinality as later(item, ordinal)
                where later.ordinal > handoff.ordinal and later.item ->> 'disposition' in (${sql.join(
                  NATIVE_RESTART_CLAIM_DISPOSITIONS.map(disposition => sql`${disposition}`), sql`, `)})))`))));
  return rows.map(row => row.runId);
}

/** Only a header that decrypted has a repeatable answer: a key or material failure may not recur. */
function inspectUpgradeHeaderMaterial(binding: Binding, material: Record<string, unknown>) {
  let contents: string;
  try { contents = decryptHeaderPartSync(createLocalEncryptedCipher("read"), binding, material); }
  catch { return { decrypted: false as const, identity: null }; }
  return { decrypted: true as const, identity: inspectDurablePrpCheckpointHeader(contents) };
}

/** Inspect only the bounded encrypted header. Protocol interpretation stays in Runner. */
export function inspectNativeRunnerUpgradeHeader(binding: Binding, material: Record<string, unknown>) {
  return inspectUpgradeHeaderMaterial(binding, material).identity;
}

/** The only header fields that rollout evidence compares, and that a memo keeps. */
export type NativeRunnerUpgradeHeaderIdentity = Pick<DurableRecoveryIdentity,
  "runId" | "runnerInstanceId" | "normalizedSessionId" | "environmentLeaseId">;
const upgradeHeaderIdentity = (identity: DurableRecoveryIdentity | null): NativeRunnerUpgradeHeaderIdentity | null => identity && {
  runId: identity.runId, runnerInstanceId: identity.runnerInstanceId,
  normalizedSessionId: identity.normalizedSessionId, environmentLeaseId: identity.environmentLeaseId };

/** One read of header evidence. `known` is a JSON object from binding to the row
 * revision this read answers without the material. Call `finish` after a completed read. */
export type NativeRunnerUpgradeHeaderRead = {
  readonly known: string;
  inspect(binding: Binding, revision: string, material: Record<string, unknown> | null): NativeRunnerUpgradeHeaderIdentity | null;
  finish(): void;
};

/** PostgreSQL writes a new row version, with a new xmin or ctid, for every change to
 * a row, so an unchanged revision means unchanged material. The write time and stored
 * size are included so that no single field carries that guarantee. */
export function nativeRunnerCheckpointRevisionSql(checkpoint: SQL) {
  return sql`${checkpoint}.xmin::text || ':' || ${checkpoint}.ctid::text
    || ':' || (extract(epoch from ${checkpoint}.updated_at) * 1000000)::bigint::text
    || ':' || pg_column_size(${checkpoint}.material)::text`;
}

/** `material` must already be null for a row the reader will not inspect. The statement
 * that reads a run sends its header's material only for a revision the read does not know. */
export function nativeRunnerUpgradeHeaderSql(read: Pick<NativeRunnerUpgradeHeaderRead, "known">,
  row: { companyId: SQL; issueId: SQL; runId: SQL; revision: SQL; material: SQL }) {
  return {
    join: sql`left join jsonb_each_text(${read.known}::jsonb) as known_header(binding, revision)
      on known_header.binding = ${row.companyId}::text || '/' || ${row.issueId}::text || '/' || ${row.runId}::text`,
    revision: sql`case when ${row.material} is not null then ${row.revision} end`,
    material: sql`case when ${row.revision} is distinct from known_header.revision then ${row.material} end`,
  };
}

/** A read that remembers nothing: every inspected header is sent and decrypted. */
export function directNativeRunnerUpgradeHeaderRead(): NativeRunnerUpgradeHeaderRead {
  return { known: "{}", finish() {},
    inspect: (binding, _revision, material) => material ? upgradeHeaderIdentity(inspectNativeRunnerUpgradeHeader(binding, material)) : null };
}

/** A digest of a value derived from the secrets key for this purpose alone. It opens nothing. */
function upgradeHeaderKeyIdentity(): string | null {
  try {
    return createHash("sha256").update(deriveLocalEncryptedInstanceSecret("native-runner-upgrade-header-memo",
      process.env, { allowCreate: false })).digest("hex");
  } catch { return null; }
}

/** Remembers the answer for a header that decrypted, so an unchanged header is not
 * sent or decrypted again. An answer is reused only for the same binding, row revision
 * and secrets key; a header that did not decrypt is read and tried on every read.
 * An entry holds four identifiers, entries are bounded in number and bytes, and a
 * read forgets every header it did not inspect, such as that of a run that ended. */
export function createNativeRunnerUpgradeHeaderMemo(limits: { maxEntries?: number; maxBytes?: number } = {}) {
  const maxEntries = limits.maxEntries ?? 1_200, maxBytes = limits.maxBytes ?? 1024 * 1024;
  type Answer = { revision: string; identity: NativeRunnerUpgradeHeaderIdentity | null };
  const entries = new Map<string, Answer & { keyIdentity: string; bytes: number }>();
  let bytes = 0;
  const forget = (key: string) => {
    const entry = entries.get(key);
    if (entry && entries.delete(key)) bytes -= entry.bytes;
  };
  return {
    get size() { return entries.size; },
    get bytes() { return bytes; },
    read(): NativeRunnerUpgradeHeaderRead {
      let keyIdentity = entries.size ? upgradeHeaderKeyIdentity() : undefined;
      const usable = new Map([...entries].filter(([, entry]) => entry.keyIdentity === keyIdentity));
      const reused = new Set<string>(), decrypted = new Map<string, Answer>();
      let keyChanged = false;
      // A direct read loads the key for each header, after the query. An answer from memory
      // is as conservative only if the key is loaded and unchanged when the answer is used.
      const sameKey = () => {
        const now = upgradeHeaderKeyIdentity();
        if (keyIdentity === undefined) keyIdentity = now;
        const same = now !== null && now === keyIdentity;
        if (!same) keyChanged = true;
        return same;
      };
      return {
        known: JSON.stringify(Object.fromEntries([...usable].map(([key, entry]) => [key, entry.revision]))),
        inspect(binding, revision, material) {
          const key = `${binding.companyId}/${binding.issueId}/${binding.runId}`;
          if (!material) {
            // The query withholds material only for a revision this read offered.
            const entry = usable.get(key);
            if (entry?.revision !== revision || !sameKey()) return null;
            reused.add(key);
            return entry.identity;
          }
          const before = sameKey();
          const result = inspectUpgradeHeaderMaterial(binding, material);
          const identity = upgradeHeaderIdentity(result.identity);
          if (result.decrypted && before && sameKey()) decrypted.set(key, { revision, identity });
          else decrypted.delete(key);
          return identity;
        },
        finish() {
          // A read that saw the key missing or changed keeps and remembers nothing.
          const current = keyChanged || !keyIdentity ? null : keyIdentity;
          for (const [key, entry] of entries) {
            if (!reused.has(key) || entry.keyIdentity !== current) forget(key);
          }
          for (const [key, answer] of current ? decrypted : []) {
            const size = 2 * (key.length + answer.revision.length + current!.length
              + Object.values(answer.identity ?? {}).reduce((sum, value) => sum + value.length, 0));
            forget(key);
            entries.set(key, { ...answer, keyIdentity: current!, bytes: size });
            bytes += size;
          }
          for (const key of entries.keys()) {
            if (entries.size <= maxEntries && bytes <= maxBytes) break;
            forget(key);
          }
        },
      };
    },
  };
}
