import { is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import type { PersistedNativeSession } from "../../vendor/paperclip-runner/index.js";
import { RUN_CONTENT_DELETED_MARKER } from "../tool-access/connections/run-session-reset.js";
import { executeUnsafeSql, getUnsafeSqlClient } from "../prepared-statements.js";
import {
  createNativeControllerRecovery,
  type NativeControllerCompatibility,
} from "./native-controller-recovery.js";
import {
  getInFlightNativeRunnerCheckpointWrite,
  type NativeRunnerCheckpointOwner,
} from "./native-runner-checkpoint.js";
import { readLocalWrittenUpgradeHeader } from "./native-runner-checkpoint-upgrade-header.js";
import type { PaperclipControlPlaneBinding } from "./paperclip-control-plane-port.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPostgresLockNotAvailable(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if ((current as { code?: unknown }).code === "55P03") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const FAST_OWNED_PRE_RESULT_SESSION_CHECKPOINT_SQL = `
  with locked_owner as (
    select lease_expires_at, result_id
    from native_run_finalizations
    where company_id = $1::uuid
      and issue_id = $2::uuid
      and run_id = $3::uuid
      and controller_boot_id = $4::text
      and controller_generation = $5::integer
      and lease_owner = $6::text
      and lease_owner is not null
    for update nowait
  ), locked_run as (
    select id
    from heartbeat_runs
    where exists (
        select 1 from locked_owner
        where lease_expires_at > clock_timestamp()
          and result_id is null
      )
      and id = $3::uuid
      and company_id = $1::uuid
      and agent_id = $7::uuid
      and status = 'running'
      and runtime_mode = 'native'
      and native_issue_id = $2::uuid
      and native_session_id = $8::uuid
      and runner_instance_id = $9::uuid
      and completion_contract_id = $10::uuid
      and completion_contract_sha256 = $11::text
      and (result_json ->> $12::text) is null
      and (result_json -> 'nativeCancellation') is null
      and (result_json -> 'cancellation') is null
      and (result_json -> 'startupCancellation') is null
    for update nowait
  ), checkpoint_header as (
    select material
    from native_runner_checkpoints
    where (select count(*) from locked_run) = 1
      and run_id = $3::uuid
      and company_id = $1::uuid
      and issue_id = $2::uuid
      and part = 'header'
    for share nowait
  ), admitted as (
    select ((select count(*) from checkpoint_header) = 1) as has_header
    from locked_run
    cross join locked_owner
    where locked_owner.lease_expires_at > clock_timestamp()
      and locked_owner.result_id is null
      and (
        (select count(*) from checkpoint_header) = 0
        or (
          $13::text is not null
          and (select count(*) from checkpoint_header) = 1
          and (select material ->> 'ciphertext' from checkpoint_header) = $13::text
          and coalesce((select material ->> 'schema' from checkpoint_header), '')
            not like 'paperclip.native-runner-checkpoint-retirement.%'
        )
      )
  ), updated as (
    update heartbeat_runs hr
    set runner_profile_json = coalesce(hr.runner_profile_json, '{}'::jsonb)
          || case when admitted.has_header then $14::jsonb else $15::jsonb end,
        session_id_after = $16::text,
        native_phase = 'observed',
        native_phase_updated_at = $17::timestamptz,
        updated_at = $17::timestamptz
    from admitted
    where hr.id = $3::uuid
    returning hr.id
  )
  select id from updated`;

/**
 * Executes an owned pre-result `PaperclipControlPlanePort.checkpointSession`
 * in a single autocommit SQL CTE statement (avoiding `BEGIN` + `COMMIT` round
 * trips) while preserving coordinator-first `FOR UPDATE` locking on
 * `native_run_finalizations` -> `heartbeat_runs`, post-lock wall-clock
 * `lease_expires_at > clock_timestamp()` verification, and PRP upgrade-header
 * ciphertext verification.
 *
 * Returns `false` without mutating any state when preconditions do not hold so
 * the caller falls back to its multi-statement transaction path.
 */
export async function tryFastCheckpointNativeSession(input: {
  db: Db;
  binding: PaperclipControlPlaneBinding;
  snapshot: PersistedNativeSession;
  nativeRecovery?: {
    compatibility: NativeControllerCompatibility;
    owner: NativeRunnerCheckpointOwner;
  };
  signal?: AbortSignal;
  assertActive: () => void;
}): Promise<boolean> {
  const { db, binding, snapshot, nativeRecovery, signal, assertActive } = input;
  if (
    !nativeRecovery ||
    snapshot.semanticResult ||
    snapshot.backendKind === "mock" ||
    signal?.aborted ||
    is(db, PgTransaction)
  ) {
    return false;
  }
  const unsafeClient = getUnsafeSqlClient(db);
  if (!unsafeClient) return false;
  if (
    !UUID_RE.test(binding.companyId) ||
    !UUID_RE.test(binding.issueId) ||
    !UUID_RE.test(binding.runId) ||
    !UUID_RE.test(binding.agentId) ||
    !UUID_RE.test(binding.sessionId) ||
    !UUID_RE.test(binding.sourceInstanceId) ||
    !UUID_RE.test(binding.completionContractId)
  ) {
    return false;
  }

  const { owner, compatibility } = nativeRecovery;
  if (
    !owner.leaseOwner ||
    owner.runId !== binding.runId ||
    owner.authorityRunId !== binding.runId ||
    owner.companyId !== binding.companyId ||
    owner.issueId !== binding.issueId ||
    !Number.isInteger(owner.generation)
  ) {
    return false;
  }
  const inFlightCheckpoint = getInFlightNativeRunnerCheckpointWrite(binding.runId);
  if (inFlightCheckpoint) {
    assertActive();
    await inFlightCheckpoint;
  }
  assertActive();
  const localHeader = readLocalWrittenUpgradeHeader(binding);
  if (
    localHeader !== null &&
    (localHeader.normalizedSessionId !== snapshot.identity.sessionId ||
      localHeader.runnerInstanceId !== binding.sourceInstanceId)
  ) {
    return false;
  }
  const nowIso = new Date().toISOString();
  const sessionIdAfter = snapshot.providerSessionId ?? snapshot.sessionId;
  const clonedSnapshot = structuredClone(snapshot) as unknown as Record<string, unknown>;
  const patchWithHeaderJson = JSON.stringify({
    sessionCheckpoint: clonedSnapshot,
    nativeControllerRecovery: createNativeControllerRecovery(snapshot, compatibility, {
      runId: binding.runId,
      runnerInstanceId: binding.sourceInstanceId,
      normalizedSessionId: snapshot.identity.sessionId,
    }),
  });
  const patchWithoutHeaderJson = JSON.stringify({
    sessionCheckpoint: clonedSnapshot,
    nativeControllerRecovery: createNativeControllerRecovery(snapshot, compatibility, null),
  });
  let rows: Array<{ id: string }>;
  try {
    rows = await executeUnsafeSql<{ id: string }>(
      unsafeClient,
      FAST_OWNED_PRE_RESULT_SESSION_CHECKPOINT_SQL,
      [
        binding.companyId,
        binding.issueId,
        binding.runId,
        owner.bootId,
        owner.generation,
        owner.leaseOwner,
        binding.agentId,
        binding.sessionId,
        binding.sourceInstanceId,
        binding.completionContractId,
        binding.completionContractSha256,
        RUN_CONTENT_DELETED_MARKER,
        localHeader?.headerCiphertext ?? null,
        patchWithHeaderJson,
        patchWithoutHeaderJson,
        sessionIdAfter,
        nowIso,
      ],
    );
  } catch (error) {
    if (isPostgresLockNotAvailable(error)) return false;
    throw error;
  }
  if (rows.length !== 1) return false;
  assertActive();
  return true;
}
