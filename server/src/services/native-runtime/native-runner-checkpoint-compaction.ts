import { and, asc, eq, gt, inArray, isNotNull, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  type Db,
} from "@paperclipai/db";
import { decodeDurablePrpCheckpoint, safeErrorCauseCode } from "../../vendor/paperclip-runner/index.js";
import { createLocalEncryptedCipher } from "../../secrets/local-encrypted-provider.js";
import { readNativeCheckpointRetirement } from "./native-runner-checkpoint-retirement.js";
import {
  decryptNativeRunnerCheckpointParts,
  encryptNativeRunnerCheckpointParts,
} from "./native-runner-checkpoint.js";

const UNCOMPACTED_HEADER_MIN_BYTES = 2_048;
const SETTLED_RUN_STATUSES = ["succeeded", "failed", "cancelled"] as const;
const SETTLED_FINALIZATION_PHASES = ["committed", "terminal_failure"] as const;

export type NativeRunnerCheckpointCompactionOptions = {
  maxRuns?: number;
  afterRunId?: string;
  minHeaderBytes?: number;
  signal?: AbortSignal;
};

export type NativeRunnerCheckpointCompactionResult = {
  inspectedRuns: number;
  compactedRuns: number;
  skippedRuns: number;
  failedRuns: number;
  failureCodes: Record<string, number>;
  beforeBytes: number;
  afterBytes: number;
  nextCursor: string | null;
};

type SingleRunCompactionOutcome =
  | { status: "compacted"; beforeBytes: number; afterBytes: number }
  | { status: "skipped" }
  | { status: "failed"; code: string };

function classifyCompactionFailure(error: unknown): string {
  const safeCode = safeErrorCauseCode(error);
  if (safeCode) return safeCode;
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    const raw = (error as { code: string }).code;
    if (/^[a-z0-9_:-]{1,80}$/i.test(raw)) return raw;
  }
  if (error instanceof Error && /^[a-z0-9_:-]{1,80}$/i.test(error.message)) {
    return error.message;
  }
  return "checkpoint_compaction_failed";
}

function sameRecordsMap(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

export async function compactSettledNativeRunnerCheckpoints(
  db: Db,
  options: NativeRunnerCheckpointCompactionOptions = {},
): Promise<NativeRunnerCheckpointCompactionResult> {
  const maxRuns = Math.max(1, Math.min(options.maxRuns ?? 50, 500));
  const minHeaderBytes = Math.max(512, options.minHeaderBytes ?? UNCOMPACTED_HEADER_MIN_BYTES);
  const siblingRuns = alias(heartbeatRuns, "sibling_runs");

  const candidates = await db
    .select({
      runId: nativeRunnerCheckpoints.runId,
      companyId: nativeRunnerCheckpoints.companyId,
      issueId: nativeRunnerCheckpoints.issueId,
    })
    .from(nativeRunnerCheckpoints)
    .innerJoin(nativeRunFinalizations, eq(nativeRunFinalizations.runId, nativeRunnerCheckpoints.runId))
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, nativeRunFinalizations.runId))
    .where(and(
      sql`${nativeRunnerCheckpoints.part} = 'header'`,
      options.afterRunId ? gt(nativeRunnerCheckpoints.runId, options.afterRunId) : undefined,
      sql`pg_column_size(${nativeRunnerCheckpoints.material}) > ${minHeaderBytes}`,
      sql`coalesce(${nativeRunnerCheckpoints.material}->>'schema', '') not like 'paperclip.native-runner-checkpoint-retirement.%'`,
      sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ? 'nativeHarnessFilesystemIndependence')`,
      notExists(
        db.select({ id: siblingRuns.id })
          .from(siblingRuns)
          .where(and(
            eq(siblingRuns.companyId, heartbeatRuns.companyId),
            isNotNull(heartbeatRuns.nativeSessionId),
            eq(siblingRuns.nativeSessionId, heartbeatRuns.nativeSessionId),
            sql`coalesce(${siblingRuns.runnerProfileJson}, '{}'::jsonb) ? 'nativeHarnessFilesystemIndependence'`,
          )),
      ),
      inArray(heartbeatRuns.status, [...SETTLED_RUN_STATUSES]),
      isNotNull(heartbeatRuns.finishedAt),
      inArray(nativeRunFinalizations.phase, [...SETTLED_FINALIZATION_PHASES]),
      isNull(nativeRunFinalizations.leaseOwner),
      isNull(nativeRunFinalizations.recoveryState),
    ))
    .orderBy(asc(nativeRunnerCheckpoints.runId))
    .limit(maxRuns + 1);

  const page = candidates.slice(0, maxRuns);
  const result: NativeRunnerCheckpointCompactionResult = {
    inspectedRuns: 0,
    compactedRuns: 0,
    skippedRuns: 0,
    failedRuns: 0,
    failureCodes: {},
    beforeBytes: 0,
    afterBytes: 0,
    nextCursor: candidates.length > maxRuns ? page.at(-1)?.runId ?? null : null,
  };

  let lastProcessedRunId: string | null = options.afterRunId ?? null;
  for (const candidate of page) {
    if (options.signal?.aborted) {
      result.nextCursor = lastProcessedRunId;
      break;
    }
    result.inspectedRuns += 1;
    const outcome = await compactOneSettledRun(db, candidate, minHeaderBytes);
    lastProcessedRunId = candidate.runId;
    if (outcome.status === "compacted") {
      result.compactedRuns += 1;
      result.beforeBytes += outcome.beforeBytes;
      result.afterBytes += outcome.afterBytes;
    } else if (outcome.status === "skipped") {
      result.skippedRuns += 1;
    } else {
      result.failedRuns += 1;
      result.failureCodes[outcome.code] = (result.failureCodes[outcome.code] ?? 0) + 1;
    }
  }

  return result;
}

async function compactOneSettledRun(
  db: Db,
  binding: { companyId: string; issueId: string; runId: string },
  minHeaderBytes: number,
): Promise<SingleRunCompactionOutcome> {
  try {
    return await db.transaction(async tx => {
      const lockedCoordinator = await tx.execute<{
        phase: string;
        leaseOwner: string | null;
        recoveryState: string | null;
      }>(sql`
        select phase, lease_owner as "leaseOwner", recovery_state as "recoveryState"
        from native_run_finalizations
        where company_id = ${binding.companyId}::uuid
          and issue_id = ${binding.issueId}::uuid
          and run_id = ${binding.runId}::uuid
        for update skip locked`);
      const coordinator = lockedCoordinator[0];
      if (!coordinator
        || !SETTLED_FINALIZATION_PHASES.includes(coordinator.phase as typeof SETTLED_FINALIZATION_PHASES[number])
        || coordinator.leaseOwner !== null
        || coordinator.recoveryState !== null) {
        return { status: "skipped" };
      }

      const [activeIssue] = await tx
        .select({ executionRunId: issues.executionRunId })
        .from(issues)
        .where(and(eq(issues.companyId, binding.companyId), eq(issues.id, binding.issueId)))
        .limit(1);
      if (activeIssue?.executionRunId !== null && activeIssue?.executionRunId !== undefined) {
        return { status: "skipped" };
      }

      const [run] = await tx
        .select({
          status: heartbeatRuns.status,
          finishedAt: heartbeatRuns.finishedAt,
          nativeSessionId: heartbeatRuns.nativeSessionId,
          hasIndependenceReceipt: sql<boolean>`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ? 'nativeHarnessFilesystemIndependence'`,
        })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.id, binding.runId)))
        .limit(1);
      if (!run || !run.finishedAt || !SETTLED_RUN_STATUSES.includes(run.status as typeof SETTLED_RUN_STATUSES[number])
        || run.hasIndependenceReceipt) {
        return { status: "skipped" };
      }
      if (run.nativeSessionId) {
        const [sessionReceipt] = await tx
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.companyId, binding.companyId),
            eq(heartbeatRuns.nativeSessionId, run.nativeSessionId),
            sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ? 'nativeHarnessFilesystemIndependence'`,
          ))
          .limit(1);
        if (sessionReceipt) return { status: "skipped" };
      }

      const rows = await tx.execute<{
        part: string;
        material: Record<string, unknown>;
        bytes: number;
      }>(sql`
        select part, material, pg_column_size(material)::int as bytes
        from native_runner_checkpoints
        where company_id = ${binding.companyId}::uuid
          and issue_id = ${binding.issueId}::uuid
          and run_id = ${binding.runId}::uuid
        for update skip locked`);
      if (!rows.length) return { status: "skipped" };

      const headerRow = rows.find(row => row.part === "header");
      if (!headerRow || headerRow.bytes <= minHeaderBytes || readNativeCheckpointRetirement(headerRow.material, binding)) {
        return { status: "skipped" };
      }

      const readCipher = createLocalEncryptedCipher("read");
      const rawParts = await decryptNativeRunnerCheckpointParts(readCipher, binding, rows);
      const decoded = decodeDurablePrpCheckpoint(rawParts);
      if (decoded.runId !== binding.runId) {
        return { status: "failed", code: "native_runner_checkpoint_binding_mismatch" };
      }

      const reencrypted = await encryptNativeRunnerCheckpointParts(binding, decoded.records);
      const verifiedParts = await decryptNativeRunnerCheckpointParts(readCipher, binding, reencrypted);
      const verified = decodeDurablePrpCheckpoint(verifiedParts);
      if (verified.runId !== binding.runId || !sameRecordsMap(decoded.records, verified.records)) {
        return { status: "failed", code: "checkpoint_compaction_verification_mismatch" };
      }

      const beforeBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
      await tx.delete(nativeRunnerCheckpoints).where(and(
        eq(nativeRunnerCheckpoints.companyId, binding.companyId),
        eq(nativeRunnerCheckpoints.issueId, binding.issueId),
        eq(nativeRunnerCheckpoints.runId, binding.runId),
      ));

      let batch: typeof reencrypted = [];
      let batchBytes = 0;
      for (const part of reencrypted) {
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

      const [afterRow] = await tx.execute<{ total: number }>(sql`
        select coalesce(sum(pg_column_size(material)), 0)::int as total
        from native_runner_checkpoints
        where company_id = ${binding.companyId}::uuid
          and issue_id = ${binding.issueId}::uuid
          and run_id = ${binding.runId}::uuid`);
      const afterBytes = afterRow?.total ?? 0;
      return { status: "compacted", beforeBytes, afterBytes };
    });
  } catch (error) {
    return { status: "failed", code: classifyCompactionFailure(error) };
  }
}
