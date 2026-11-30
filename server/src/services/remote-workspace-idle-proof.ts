import { verifiedResourceCleanup } from "./cleanup-verification-proof.js";
import { finishedIdleRun } from "./idle-work-proof.js";

/** The same exact release evidence used by the remote workspace owner. */
function releasedRemoteLease(alias: string): string {
  const receipt = `(${alias}.metadata->'remoteExecutionTermination')`;
  return `${alias}.provider IS NOT NULL AND ${alias}.provider <> 'local'
    AND ${alias}.provider_lease_id IS NOT NULL AND ${alias}.provider_lease_id <> ''
    AND ${alias}.status IN ('released', 'expired', 'failed')
    AND ${alias}.released_at IS NOT NULL AND ${alias}.cleanup_status = 'success'
    AND COALESCE(${alias}.metadata->>'pendingCleanupInFlight', 'false') = 'false'
    AND NOT (COALESCE(${alias}.metadata, '{}'::jsonb) ?| ARRAY['nativeWorkspaceExportResume', 'sandboxStopAndRetain'])
    AND ((${receipt}->>'schema' = 'paperclip.remote-termination.v1'
      AND ${receipt}->>'companyId' = ${alias}.company_id::text
      AND ${receipt}->>'runId' = ${alias}.heartbeat_run_id::text
      AND ${receipt}->>'leaseId' = ${alias}.id::text
      AND ${receipt}->>'provider' = ${alias}.provider
      AND ${receipt}->>'providerLeaseId' = ${alias}.provider_lease_id
      AND ${receipt}->>'state' IN ('stopped', 'destroyed')
      AND EXISTS (SELECT 1 FROM heartbeat_runs idle_remote_lease_run
        WHERE idle_remote_lease_run.id = ${alias}.heartbeat_run_id
          AND idle_remote_lease_run.company_id = ${alias}.company_id AND ${finishedIdleRun("idle_remote_lease_run")}))
      OR (${verifiedResourceCleanup(alias, "lease")}))`;
}

/** Fixed SQL aliases only. A retained archive is data, not a running sandbox.
 * This proves only the workspace's saved state. Run, recovery, runtime-service,
 * operation and lease work still pass through their independent sleep checks. */
export function passiveRemoteWorkspace(alias: string): string {
  const authority = `(${alias}.metadata->'remoteWorkspace')`;
  const location = `(${authority}->'location')`;
  // Reservation precedes allocation and marks the workspace dirty before use.
  // The owner already permits reusing an unused reservation. For sleep, require
  // explicit ended bootstrap evidence, no live controller, and every lease's
  // exact release proof. Never clear the reservation during this read.
  const unusedWriter = `EXISTS (SELECT 1 FROM heartbeat_runs idle_remote_writer
    WHERE idle_remote_writer.id::text = ${authority}->>'writerRunId'
      AND idle_remote_writer.company_id = ${alias}.company_id AND ${finishedIdleRun("idle_remote_writer")}
      AND idle_remote_writer.status IN ('failed', 'cancelled', 'interrupted', 'timed_out')
      AND idle_remote_writer.runtime_mode = 'legacy'
      AND idle_remote_writer.result_json->'executionRecovery'->>'kind' = 'bootstrap'
      AND idle_remote_writer.result_json->'executionRecovery'->'providerWorkStarted' = 'false'::jsonb
      AND COALESCE(idle_remote_writer.controller_lease_expires_at <= now(), true)
      AND NOT EXISTS (SELECT 1 FROM native_run_finalizations idle_remote_finalization
        WHERE idle_remote_finalization.company_id = ${alias}.company_id
          AND idle_remote_finalization.run_id = idle_remote_writer.id)
      AND NOT EXISTS (SELECT 1 FROM environment_leases idle_remote_writer_lease
        WHERE idle_remote_writer_lease.heartbeat_run_id = idle_remote_writer.id
          AND (idle_remote_writer_lease.company_id IS DISTINCT FROM ${alias}.company_id
            OR (${releasedRemoteLease("idle_remote_writer_lease")}) IS NOT TRUE)))`;
  return `jsonb_typeof(${authority}) = 'object'
    AND (${authority} - ARRAY['schema', 'epoch', 'snapshotId', 'source', 'location', 'writerRunId', 'dirty']) = '{}'::jsonb
    AND ${authority}->>'schema' = 'paperclip.remote-workspace.v1'
    AND ${authority}->'dirty' = 'false'::jsonb
    AND (${authority}->'writerRunId' = 'null'::jsonb OR (${unusedWriter}))
    AND CASE WHEN jsonb_typeof(${authority}->'epoch') = 'number' THEN
      (${authority}->>'epoch')::numeric BETWEEN 1 AND 9007199254740991
      AND trunc((${authority}->>'epoch')::numeric) = (${authority}->>'epoch')::numeric ELSE false END
    AND jsonb_typeof(${authority}->'source') = 'object'
    AND (${authority}->'source'->>'kind' = 'empty' OR (${authority}->'source'->>'kind' = 'git'
      AND jsonb_typeof(${authority}->'source'->'repoUrl') = 'string' AND length(${authority}->'source'->>'repoUrl') > 0
      AND (${authority}->'source'->'ref' = 'null'::jsonb OR jsonb_typeof(${authority}->'source'->'ref') = 'string')))
    AND (EXISTS (SELECT 1 FROM execution_workspace_snapshots idle_remote_snapshot
      JOIN workspace_operations idle_remote_save ON idle_remote_save.id = idle_remote_snapshot.source_operation_id
      WHERE jsonb_typeof(${authority}->'snapshotId') = 'string'
        AND idle_remote_snapshot.id::text = ${authority}->>'snapshotId'
        AND idle_remote_snapshot.company_id = ${alias}.company_id
        AND idle_remote_snapshot.execution_workspace_id = ${alias}.id
        AND idle_remote_snapshot.status = 'committed'
        AND idle_remote_snapshot.format = 'paperclip.remote-workspace-archive.v1'
        AND idle_remote_snapshot.generation > 0 AND idle_remote_snapshot.epoch > 0
        -- An unchanged final save can reuse an older committed snapshot.
        AND CASE WHEN jsonb_typeof(${authority}->'epoch') = 'number' THEN
          (${authority}->>'epoch')::numeric >= idle_remote_snapshot.epoch ELSE false END
        AND idle_remote_snapshot.object_key LIKE idle_remote_snapshot.company_id::text || '/workspace-snapshots/'
          || idle_remote_snapshot.execution_workspace_id::text || '/' || idle_remote_snapshot.id::text || '/%'
        AND idle_remote_snapshot.sha256 ~ '^[a-f0-9]{64}$'
        AND idle_remote_snapshot.manifest_digest ~ '^[a-f0-9]{64}$'
        AND idle_remote_snapshot.byte_size >= 35 AND jsonb_typeof(idle_remote_snapshot.key) = 'object'
        AND idle_remote_snapshot.key->>'scheme' = 'local_encrypted_v1'
        AND jsonb_typeof(idle_remote_snapshot.key->'iv') = 'string'
        AND idle_remote_snapshot.key->>'iv' ~ '^[A-Za-z0-9+/]{16}$'
        AND jsonb_typeof(idle_remote_snapshot.key->'tag') = 'string'
        AND idle_remote_snapshot.key->>'tag' ~ '^[A-Za-z0-9+/]{22}==$'
        AND jsonb_typeof(idle_remote_snapshot.key->'ciphertext') = 'string'
        AND length(idle_remote_snapshot.key->>'ciphertext') > 0
        AND idle_remote_snapshot.key->>'ciphertext' ~ '^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
        AND idle_remote_snapshot.delete_after IS NULL AND idle_remote_snapshot.last_error IS NULL
        AND idle_remote_save.company_id = ${alias}.company_id
        AND idle_remote_save.execution_workspace_id = ${alias}.id
        AND idle_remote_save.phase IN ('remote_workspace_snapshot', 'remote_workspace_migration')
        AND idle_remote_save.status = 'succeeded' AND idle_remote_save.finished_at IS NOT NULL
        AND idle_remote_save.heartbeat_run_id IS NOT DISTINCT FROM idle_remote_snapshot.source_run_id
        AND (idle_remote_snapshot.source_run_id IS NULL OR EXISTS (
          SELECT 1 FROM heartbeat_runs idle_remote_source WHERE idle_remote_source.id = idle_remote_snapshot.source_run_id
            AND idle_remote_source.company_id = ${alias}.company_id AND ${finishedIdleRun("idle_remote_source")})))
      OR (${authority}->'snapshotId' = 'null'::jsonb AND ${location} = 'null'::jsonb AND (${unusedWriter})
        AND NOT (COALESCE(${alias}.metadata, '{}'::jsonb) ?| ARRAY['workspaceFilesUnavailable', 'legacyWorkspaceRecoveryMigration',
          'remoteWorkspaceUnchangedBaseline', 'remoteWorkspaceSnapshotRepositories', 'remoteWorkspaceRecoveredFiles',
          'remoteWorkspaceRecoverySourceRunIds', 'remoteWorkspaceAbandonedEpochs'])))
    AND (${location} = 'null'::jsonb OR (jsonb_typeof(${location}) = 'object'
      AND (${location} - ARRAY['environmentId', 'leaseId', 'providerLeaseId', 'remoteCwd']) = '{}'::jsonb
      AND jsonb_typeof(${location}->'remoteCwd') = 'string' AND length(${location}->>'remoteCwd') > 0
      AND EXISTS (SELECT 1 FROM environment_leases idle_remote_lease
        WHERE idle_remote_lease.id::text = ${location}->>'leaseId'
          AND idle_remote_lease.company_id = ${alias}.company_id
          AND idle_remote_lease.environment_id::text = ${location}->>'environmentId'
          AND idle_remote_lease.provider_lease_id = ${location}->>'providerLeaseId'
          AND idle_remote_lease.metadata->>'remoteCwd' = ${location}->>'remoteCwd'
          AND (idle_remote_lease.execution_workspace_id IS NULL OR idle_remote_lease.execution_workspace_id = ${alias}.id)
          AND (${releasedRemoteLease("idle_remote_lease")}))))`;
}
