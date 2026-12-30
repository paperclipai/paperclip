import type { Db } from "@paperclipai/db";
import { DATABASE_WORK_CHANNEL, withSingleStatementDatabaseWork } from "@paperclipai/db/work-signals";
import type { DurablePrpCheckpoint } from "../../vendor/paperclip-runner/index.js";
import { notifyLiveRunRecovery } from "../live-run-recovery-notifications.js";
import { executeUnsafeSql, getUnsafeSqlClient } from "../prepared-statements.js";
import type { NativeRunnerCheckpointOwner } from "./native-runner-checkpoint.js";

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

const SETTLED_OWNER_CHECKPOINT_SAVE_SQL = `
  with fence as (
    select pg_advisory_xact_lock(hashtextextended($11::text, 0))
  ), locked_owner as (
    select lease_owner, lease_expires_at, result_id
    from native_run_finalizations
    cross join fence
    where company_id = $1::uuid
      and issue_id = $2::uuid
      and run_id = $3::uuid
      and controller_boot_id = $4::text
      and controller_generation = $5::integer
    for update nowait
  ), settled_owner as (
    select 1
    from locked_owner
    where result_id is not null
      and not (
        lease_owner = $6::text
        and lease_expires_at is not null
        and lease_expires_at > clock_timestamp()
      )
  ), locked_issue as (
    select i.execution_run_id
    from issues i
    where (select count(*) from settled_owner) = 1
      and i.company_id = $1::uuid
      and i.id = $2::uuid
  ), locked_leases as (
    select el.metadata
    from environment_leases el
    where (select count(*) from settled_owner) = 1
      and el.company_id = $1::uuid
      and el.heartbeat_run_id = $3::uuid
    for share nowait
  ), locked_header as (
    select h.material
    from "native_runner_checkpoints" h
    where (select count(*) from settled_owner) = 1
      and h.company_id = $1::uuid
      and h.run_id = $3::uuid
      and h.part = 'header'
    for update nowait
  ), admitted as (
    select 1
    from settled_owner
    cross join locked_issue li
    where not exists (
      select 1 from locked_leases ll
      where ll.metadata->'portableTaskSuccessor' is not null
    )
    and not exists (
      select 1 from locked_header lh
      where coalesce(lh.material->>'schema', '') like 'paperclip.native-runner-checkpoint-retirement.%'
    )
    and (
      li.execution_run_id is null
      or li.execution_run_id = $3::uuid
      or exists (
        select 1 from native_run_finalizations s
        where s.run_id = li.execution_run_id
          and s.company_id = $1::uuid
          and s.issue_id = $2::uuid
          and s.controller_boot_id = $4::text
          and s.lease_expires_at > clock_timestamp()
      )
    )
  ), written as (
    insert into "native_runner_checkpoints" (company_id, issue_id, run_id, part, material)
    select $1::uuid, $2::uuid, $3::uuid,
      part.value ->> 'part', part.value -> 'material'
    from admitted
    cross join jsonb_array_elements($7::jsonb) as part(value)
    on conflict (run_id, part) do update
      set material = excluded.material, updated_at = now()
      where coalesce("native_runner_checkpoints".material->>'schema', '')
        not like 'paperclip.native-runner-checkpoint-retirement.%'
    returning 1
  ), notified as (
    select pg_notify($8::text, payload)
    from admitted
    cross join jsonb_array_elements_text($9::jsonb) as notification(payload)
    where (select count(*) from written) = $10::integer
  )
  select
    (select count(*)::int from admitted) as admitted,
    (select count(*)::int from written) as written,
    (select count(*)::int from notified) as notified`;

/**
 * Single-statement atomic checkpoint save for a finalized predecessor run
 * (`result_id IS NOT NULL`, no new work commands) handing off an in-place warm
 * `run.attach` transition to an active same-boot successor run.
 *
 * Replaces a 4-round-trip `persistenceDb.transaction` (`BEGIN` + `SELECT FOR UPDATE`
 * + `SELECT pg_notify` + `INSERT` + `COMMIT`) with 1 atomic SQL CTE while
 * preserving advisory-lock work-signal fencing and retirement checks. Returns
 * `false` without mutating state whenever any precondition fails so the caller
 * falls back to the full transaction path.
 */
export async function trySettledOwnerCheckpointFastSave(input: {
  persistenceDb: Db;
  owner: NativeRunnerCheckpointOwner;
  checkpoint: DurablePrpCheckpoint;
  changed: ReadonlyArray<{ part: string; material: Record<string, unknown> }>;
  hasNewWork: boolean;
}): Promise<boolean> {
  const { persistenceDb, owner, checkpoint, changed, hasNewWork } = input;
  if (
    hasNewWork ||
    !owner.leaseOwner ||
    changed.length === 0 ||
    checkpoint.reset ||
    checkpoint.removedRecords.length > 0 ||
    checkpoint.predecessor !== null ||
    owner.runId !== owner.authorityRunId ||
    !Number.isInteger(owner.generation)
  ) {
    return false;
  }
  const unsafeClient = getUnsafeSqlClient(persistenceDb);
  if (
    !unsafeClient ||
    !UUID_RE.test(owner.companyId) ||
    !UUID_RE.test(owner.issueId) ||
    !UUID_RE.test(owner.runId)
  ) {
    return false;
  }
  const payloadJson = JSON.stringify(
    changed.map((part) => ({ part: part.part, material: part.material })),
  );
  const recoveryScope = { companyId: owner.companyId, runId: owner.runId };
  try {
    return await withSingleStatementDatabaseWork(
      persistenceDb,
      async (workConn, { statementFenceToken, getCommitNotifications }) => {
        await notifyLiveRunRecovery(workConn, recoveryScope);
        const notificationsJson = JSON.stringify(getCommitNotifications());
        const [saved] = await executeUnsafeSql<{
          admitted: number;
          written: number;
          notified: number;
        }>(unsafeClient, SETTLED_OWNER_CHECKPOINT_SAVE_SQL, [
          owner.companyId,
          owner.issueId,
          owner.runId,
          owner.bootId,
          owner.generation,
          owner.leaseOwner,
          payloadJson,
          DATABASE_WORK_CHANNEL,
          notificationsJson,
          changed.length,
          statementFenceToken,
        ]);
        return saved?.admitted === 1 && saved.written === changed.length;
      },
    );
  } catch (error) {
    if (isPostgresLockNotAvailable(error)) return false;
    throw error;
  }
}
