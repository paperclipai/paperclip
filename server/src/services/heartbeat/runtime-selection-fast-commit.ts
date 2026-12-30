import { sql } from "drizzle-orm";
import {
  agents,
  completionContracts,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import {
  DATABASE_WORK_CHANNEL,
  withSingleStatementDatabaseWork,
} from "@paperclipai/db/work-signals";
import type { ProviderResourceDisposition } from "../environment-runtime.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { legacyControllerBootId } from "../legacy-controller-lease.js";
import { notifyLiveRunRecovery } from "../live-run-recovery-notifications.js";
import { NATIVE_PREPARATION_FENCING_VERSION } from "../native-runtime/native-active-runs.js";
import {
  nativeCompletionContractLockKey,
  type PrefetchedNativeCompletionContractCandidate,
} from "../native-runtime/index.js";
import { PROVIDER_TRACE_MAX_BYTES } from "../provider-trace-store.js";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";

export interface FusedWarmExecutionStartInput {
  startedAt: Date;
  sessionIdBefore: string | null;
  getContextSnapshot: () => Record<string, unknown>;
  logStore: string;
  logRef: string;
  storeIsS3: boolean;
}

export type FastWarmNativeRuntimeSelectionResult =
  | { committed: false }
  | {
      committed: true;
      startedEventSeq?: number;
      committedAt: Date;
      persistedContextSnapshot?: Record<string, unknown>;
    };

export interface FastWarmNativeRuntimeSelectionInput {
  companyId: string;
  agentId: string;
  issueId: string;
  runId: string;
  nativeSessionId: string;
  nativeRunnerInstanceId: string;
  nativeExecution: NativeExecutionInput;
  nativeRuntimeResolution: {
    resolverVersion: string;
    reason: string;
    profile: Record<string, unknown>;
  };
  prefetchedContractCandidate: PrefetchedNativeCompletionContractCandidate;
  completionContractId: string;
  completionContractSha256: string;
  previousNativeRun: {
    id: string;
    nativeSessionId: string | null;
    runnerInstanceId: string | null;
    processPid: number | null;
    processGroupId: number | null;
    processStartedAt: Date | null;
    processHostHash: string | null;
  };
  executionPlacement?: unknown;
  providerTraceRequested: boolean;
  providerTraceId: string | null;
  nativeGrokChatNoteStart?: number;
  deliveredContinuationMessages: Record<string, string>;
  bootstrapDeliveredContinuationMessages: Record<string, string>;
  toolRefreshOnResume: boolean;
  providerResourceDisposition: ProviderResourceDisposition | undefined;
  nativeToolContractFingerprint: string;
  nativeResumeCheckpoint: Record<string, unknown> | null;
  fusedExecutionStart?: FusedWarmExecutionStartInput;
}

/**
 * Commits warm follow-up `runtime_selection` in a single atomic PostgreSQL
 * statement (`1` DB round-trip instead of a `7`-wave `BEGIN ... COMMIT`
/**
 * Commits native runtime selection for a warm follow-up turn in a single atomic
 * PostgreSQL statement (instead of a multi-round-trip `BEGIN ... COMMIT`
 * transaction) when inserting a new completion-contract revision (`needsInsert: true`)
 * for an already-loaded prior native session.
 *
 * Snapshot- and contention-safety:
 * - Only runs when `needsInsert === true` (`needsInsert === false` delegates to
 *   `runSelectionTx`, which re-verifies contract freshness in a new statement
 *   after acquiring the locks).
 * - Uses `FOR KEY SHARE SKIP LOCKED` / `FOR UPDATE SKIP LOCKED` on `issues` and
 *   `heartbeat_runs` plus non-blocking `pg_try_advisory_xact_lock` on the
 *   completion-contract key so the statement never blocks waiting on another writer.
 * - `INSERT INTO completion_contracts (..., revision = expectedLatestRevision + 1)
 *   ON CONFLICT DO NOTHING` probes PostgreSQL's live B-tree unique index
 *   (`completion_contracts_issue_revision_uq`, independent of the statement-start
 *   MVCC snapshot), so if any concurrent writer committed a newer contract revision,
 *   `inserted_contract` returns `0` rows and `updated_run` commits `0` rows (`false`),
 *   falling back cleanly to `runSelectionTx()`.
 */
export async function tryFastCommitWarmNativeRuntimeSelection(
  db: Db,
  input: FastWarmNativeRuntimeSelectionInput,
): Promise<boolean> {
  const result = await tryFastCommitWarmNativeRuntimeSelectionDetailed(db, input);
  return result.committed;
}

export async function tryFastCommitWarmNativeRuntimeSelectionDetailed(
  db: Db,
  input: FastWarmNativeRuntimeSelectionInput,
): Promise<FastWarmNativeRuntimeSelectionResult> {
  if (
    !input.prefetchedContractCandidate.needsInsert ||
    typeof (db as { execute?: unknown }).execute !== "function" ||
    (input.prefetchedContractCandidate.expectedLatestId === null) !==
      (input.prefetchedContractCandidate.expectedLatestRevision === null)
  ) {
    return { committed: false };
  }

  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const fused = input.fusedExecutionStart;
  const fusedContextSnapshot = fused ? fused.getContextSnapshot() : undefined;
  const fusedContextJson = fusedContextSnapshot
    ? JSON.stringify(fusedContextSnapshot)
    : null;
  const fusedStartedAtIso = fused ? fused.startedAt.toISOString() : null;
  const candidateRow = input.prefetchedContractCandidate.row;
  const expectedLatestId = input.prefetchedContractCandidate.expectedLatestId;
  const expectedLatestRevision =
    input.prefetchedContractCandidate.expectedLatestRevision;
  const candidateCreatedAtIso =
    candidateRow.createdAt instanceof Date
      ? candidateRow.createdAt.toISOString()
      : nowIso;
  const candidateContractJson = JSON.stringify(candidateRow.contractJson);
  const contractLockKey = nativeCompletionContractLockKey(
    input.prefetchedContractCandidate.companyId,
    input.prefetchedContractCandidate.issueId,
  );
  const samePreviousSession =
    input.previousNativeRun.nativeSessionId === input.nativeSessionId;
  const inheritProcessIdentityFromPrevious =
    samePreviousSession &&
    (input.previousNativeRun.processPid != null ||
      input.previousNativeRun.processGroupId != null);
  const resolvedRunnerInstanceId =
    input.previousNativeRun.runnerInstanceId && samePreviousSession
      ? input.previousNativeRun.runnerInstanceId
      : input.nativeRunnerInstanceId;
  const driverKind =
    input.nativeExecution.session.driverKind ?? "codex_app_server";

  const baseProfileOverlay: Record<string, unknown> = {
    recoveryEventInventoryVersion: 1,
    ...(input.executionPlacement !== undefined
      ? { executionPlacement: input.executionPlacement }
      : {}),
    ...(input.providerTraceRequested
      ? {
          providerTrace: {
            mode: "raw",
            traceId: input.providerTraceId,
            maxBytes: PROVIDER_TRACE_MAX_BYTES,
          },
        }
      : {}),
    nativeExecutionInput: input.nativeExecution,
    ...(input.nativeGrokChatNoteStart !== undefined
      ? { nativeGrokChatNoteStart: input.nativeGrokChatNoteStart }
      : {}),
    nativeDeliveredContinuationMessages: input.deliveredContinuationMessages,
    nativeBootstrapDeliveredContinuationMessages:
      input.bootstrapDeliveredContinuationMessages,
    nativeToolRefreshOnResume: input.toolRefreshOnResume,
    ...(input.providerResourceDisposition !== undefined
      ? { nativeResourceDisposition: input.providerResourceDisposition }
      : {}),
    nativeToolContractFingerprint: input.nativeToolContractFingerprint,
    ...(input.nativeResumeCheckpoint
      ? { sessionCheckpoint: input.nativeResumeCheckpoint }
      : {}),
  };

  const baseResolutionProfileJson = JSON.stringify(
    input.nativeRuntimeResolution.profile,
  );
  const baseOverlayJson = JSON.stringify(baseProfileOverlay);
  const previousProcessStartedAtIso =
    samePreviousSession && input.previousNativeRun.processStartedAt
      ? input.previousNativeRun.processStartedAt.toISOString()
      : null;
  const previousProcessPid = samePreviousSession
    ? input.previousNativeRun.processPid
    : null;
  const previousProcessGroupId = samePreviousSession
    ? input.previousNativeRun.processGroupId
    : null;
  const previousProcessHostHash = samePreviousSession
    ? input.previousNativeRun.processHostHash
    : null;

  return measureRunPhase("runtime_selection.run_write", () =>
    withSingleStatementDatabaseWork(
      db,
      async (workConn, { statementFenceToken, getCommitNotifications }) => {
        if (fused) {
          await notifyLiveRunRecovery(workConn, {
            companyId: input.companyId,
            runId: input.runId,
            agentId: input.agentId,
          });
        }
        const commitNotifications = getCommitNotifications();
        const rawRows = await db.execute<{
          committed: boolean;
          started_event_seq: number | string | null;
        }>(sql`
          WITH statement_fence AS MATERIALIZED (
            SELECT pg_advisory_xact_lock(hashtextextended(${statementFenceToken}, 0)) AS fenced
          ),
          issue_lock AS MATERIALIZED (
            SELECT i.id
            FROM ${issues} i
            WHERE EXISTS (SELECT 1 FROM statement_fence)
              AND i.id = ${input.issueId}::uuid
              AND i.company_id = ${input.companyId}::uuid
            FOR KEY SHARE SKIP LOCKED
          ),
          run_lock AS MATERIALIZED (
            SELECT
              hr.id,
              hr.company_id,
              hr.agent_id,
              hr.status,
              hr.next_event_seq,
              hr.runtime_mode,
              hr.runtime_mode_resolver_version,
              hr.runtime_mode_reason,
              hr.runtime_mode_resolved_at,
              hr.controller_boot_id,
              hr.controller_lease_expires_at,
              hr.runner_instance_id,
              hr.native_session_id,
              hr.native_issue_id,
              hr.driver_kind,
              hr.driver_version,
              hr.completion_contract_id,
              hr.completion_contract_sha256,
              hr.native_phase,
              hr.native_phase_updated_at,
              hr.process_pid,
              hr.process_group_id,
              hr.process_started_at,
              hr.process_host_hash,
              hr.result_json,
              hr.runner_profile_json
            FROM ${heartbeatRuns} hr
            WHERE EXISTS (SELECT 1 FROM issue_lock)
              AND hr.id = ${input.runId}::uuid
              AND hr.company_id = ${input.companyId}::uuid
              AND hr.agent_id = ${input.agentId}::uuid
            FOR UPDATE SKIP LOCKED
          ),
          contract_lock AS MATERIALIZED (
            SELECT pg_try_advisory_xact_lock(hashtextextended(${contractLockKey}, 0)) AS acquired
            FROM run_lock
          ),
          latest_contract AS MATERIALIZED (
            SELECT cc.id, cc.revision
            FROM ${completionContracts} cc
            WHERE COALESCE((SELECT bool_and(acquired) FROM contract_lock), false)
              AND cc.company_id = ${input.prefetchedContractCandidate.companyId}::uuid
              AND cc.issue_id = ${input.prefetchedContractCandidate.issueId}::uuid
            ORDER BY cc.revision DESC
            LIMIT 1
          ),
          eligible AS MATERIALIZED (
            SELECT r.*
            FROM run_lock r
            WHERE COALESCE((SELECT bool_and(acquired) FROM contract_lock), false)
              AND ${
                expectedLatestId !== null && expectedLatestRevision !== null
                  ? sql`EXISTS (
                      SELECT 1 FROM latest_contract lc
                      WHERE lc.id = ${expectedLatestId}::uuid
                        AND lc.revision = ${expectedLatestRevision}
                    )`
                  : sql`NOT EXISTS (SELECT 1 FROM latest_contract)`
              }
              AND r.status = 'running'
              AND (r.result_json -> 'startupCancellation') IS NULL
              AND (
                r.runtime_mode <> 'legacy'
                OR r.controller_boot_id IS NULL
                OR (
                  r.controller_boot_id = ${legacyControllerBootId}::uuid
                  AND r.controller_lease_expires_at > clock_timestamp()
                )
              )
              AND (r.runtime_mode_resolved_at IS NULL OR r.runtime_mode = 'native')
              AND (coalesce(r.runner_profile_json, '{}'::jsonb) -> 'nativeExecutionInput') IS NULL
              AND (
                (coalesce(r.runner_profile_json, '{}'::jsonb) -> 'sessionCheckpoint') IS NULL
                OR (coalesce(r.runner_profile_json, '{}'::jsonb) -> 'sessionCheckpoint') = 'null'::jsonb
              )
              AND r.process_pid IS NULL
              AND r.process_group_id IS NULL
              AND r.process_started_at IS NULL
              AND (r.native_session_id IS NULL OR r.native_session_id = ${input.nativeSessionId}::uuid)
              AND NOT EXISTS (
                SELECT 1
                FROM ${heartbeatRunEvents} hre
                WHERE hre.run_id = r.id
                  AND hre.event_type IN (
                    'harness.ready',
                    'session.started',
                    'session.resumed',
                    'session.updated',
                    'turn.started',
                    'provider.event',
                    'provider.rpc_result'
                  )
              )
          ),
          updated_agent AS (
            UPDATE ${agents} a
            SET
              status = 'running',
              updated_at = ${nowIso}::timestamptz
            FROM eligible e
            WHERE ${Boolean(fused)}
              AND a.id = ${input.agentId}::uuid
              AND a.company_id = ${input.companyId}::uuid
              AND a.lifecycle_state = 'ready'
              AND a.status NOT IN ('paused', 'terminated', 'pending_approval')
            RETURNING a.id
          ),
          inserted_contract AS (
            INSERT INTO ${completionContracts} (
              id,
              company_id,
              issue_id,
              revision,
              schema_version,
              policy_version,
              risk,
              completion_authority,
              incomplete_criteria_policy,
              contract_json,
              canonical_sha256,
              created_by_actor_type,
              created_by_actor_id,
              created_at,
              supersedes_contract_id
            )
            SELECT
              ${candidateRow.id}::uuid,
              ${candidateRow.companyId}::uuid,
              ${candidateRow.issueId}::uuid,
              ${candidateRow.revision}::int,
              ${candidateRow.schemaVersion},
              ${candidateRow.policyVersion},
              ${candidateRow.risk},
              ${candidateRow.completionAuthority},
              ${candidateRow.incompleteCriteriaPolicy},
              ${candidateContractJson}::jsonb,
              ${candidateRow.canonicalSha256},
              ${candidateRow.createdByActorType},
              ${candidateRow.createdByActorId},
              ${candidateCreatedAtIso}::timestamptz,
              ${candidateRow.supersedesContractId ?? null}::uuid
            FROM eligible
            WHERE (${!fused} OR EXISTS (SELECT 1 FROM updated_agent))
            ON CONFLICT DO NOTHING
            RETURNING id
          ),
          updated_run AS (
            UPDATE ${heartbeatRuns} hr
            SET
              ${
                fused
                  ? sql`started_at = ${fusedStartedAtIso}::timestamptz,
              session_id_before = ${fused.sessionIdBefore},
              context_snapshot = ${fusedContextJson}::jsonb,
              log_store = ${fused.logStore},
              log_ref = ${fused.logRef},
              ${fused.storeIsS3 ? sql`log_bytes = NULL, log_sha256 = NULL,` : sql``}
              next_event_seq = e.next_event_seq + 1,`
                  : sql``
              }
              runtime_mode = 'native',
              legacy_process_settlement = NULL,
              controller_boot_id = NULL,
              controller_lease_expires_at = NULL,
              execution_stage = NULL,
              runtime_mode_resolver_version = COALESCE(
                e.runtime_mode_resolver_version,
                ${input.nativeRuntimeResolution.resolverVersion}
              ),
              runtime_mode_reason = COALESCE(
                e.runtime_mode_reason,
                ${input.nativeRuntimeResolution.reason}
              ),
              runtime_mode_resolved_at = COALESCE(
                e.runtime_mode_resolved_at,
                ${nowIso}::timestamptz
              ),
              runner_profile_json = (
                ${baseResolutionProfileJson}::jsonb
                || coalesce(e.runner_profile_json, '{}'::jsonb)
                || CASE
                  WHEN e.runner_instance_id IS NULL AND e.native_session_id IS NULL
                    THEN jsonb_build_object('nativePreparationFencingVersion', ${NATIVE_PREPARATION_FENCING_VERSION}::int)
                  ELSE '{}'::jsonb
                END
                || ${baseOverlayJson}::jsonb
                || CASE
                  WHEN jsonb_typeof(coalesce(e.runner_profile_json, '{}'::jsonb) -> 'inheritedProcessIdentityRunId') = 'string'
                    THEN jsonb_build_object('inheritedProcessIdentityRunId', e.runner_profile_json -> 'inheritedProcessIdentityRunId')
                  WHEN ${inheritProcessIdentityFromPrevious}
                    THEN jsonb_build_object('inheritedProcessIdentityRunId', ${input.previousNativeRun.id}::text)
                  ELSE '{}'::jsonb
                END
              ),
              runner_instance_id = CASE
                WHEN ${Boolean(input.previousNativeRun.runnerInstanceId && samePreviousSession)}
                  THEN ${resolvedRunnerInstanceId}::uuid
                WHEN e.native_session_id IS DISTINCT FROM ${input.nativeSessionId}::uuid
                  THEN ${input.nativeRunnerInstanceId}::uuid
                ELSE COALESCE(e.runner_instance_id, ${input.nativeRunnerInstanceId}::uuid)
              END,
              native_session_id = ${input.nativeSessionId}::uuid,
              process_pid = ${previousProcessPid}::int,
              process_group_id = ${previousProcessGroupId}::int,
              process_started_at = ${previousProcessStartedAtIso}::timestamptz,
              process_host_hash = ${previousProcessHostHash}::text,
              native_issue_id = COALESCE(e.native_issue_id, ${input.issueId}::uuid),
              driver_kind = COALESCE(e.driver_kind, ${driverKind}),
              driver_version = COALESCE(e.driver_version, 'phase6-v1'),
              completion_contract_id = COALESCE(e.completion_contract_id, ${input.completionContractId}::uuid),
              completion_contract_sha256 = COALESCE(e.completion_contract_sha256, ${input.completionContractSha256}),
              native_phase = COALESCE(e.native_phase, 'observed'),
              native_phase_updated_at = COALESCE(e.native_phase_updated_at, ${nowIso}::timestamptz),
              updated_at = ${nowIso}::timestamptz
            FROM eligible e
            WHERE hr.id = e.id
              AND EXISTS (SELECT 1 FROM inserted_contract)
              AND (${!fused} OR EXISTS (SELECT 1 FROM updated_agent))
            RETURNING hr.id, e.next_event_seq AS started_event_seq
          ),
          inserted_finalization AS (
            INSERT INTO ${nativeRunFinalizations} (
              run_id,
              company_id,
              issue_id,
              phase
            )
            SELECT
              ur.id,
              ${input.companyId}::uuid,
              ${input.issueId}::uuid,
              'observed'
            FROM updated_run ur
            ON CONFLICT DO NOTHING
            RETURNING run_id
          ),
          inserted_started_event AS (
            INSERT INTO ${heartbeatRunEvents} (
              company_id,
              run_id,
              agent_id,
              seq,
              event_type,
              stream,
              level,
              message
            )
            SELECT
              ${input.companyId}::uuid,
              ur.id,
              ${input.agentId}::uuid,
              ur.started_event_seq,
              'lifecycle',
              'system',
              'info',
              'run started'
            FROM updated_run ur
            WHERE ${Boolean(fused)}
            RETURNING seq
          ),
          notify_remote AS MATERIALIZED (
            SELECT pg_notify(${DATABASE_WORK_CHANNEL}, payload)
            FROM jsonb_array_elements_text(${JSON.stringify(commitNotifications)}::jsonb) AS n(payload)
            WHERE EXISTS (SELECT 1 FROM updated_run)
          )
          SELECT
            EXISTS (SELECT 1 FROM updated_run) AS committed,
            (SELECT seq FROM inserted_started_event LIMIT 1) AS started_event_seq,
            (SELECT count(*)::int FROM inserted_finalization) AS _finalizations,
            (SELECT count(*)::int FROM notify_remote) AS _notified
        `);
        const row = Array.isArray(rawRows)
          ? rawRows[0]
          : (rawRows as {
              rows?: Array<{
                committed: boolean;
                started_event_seq: number | string | null;
              }>;
            }).rows?.[0];
        if (!row?.committed) {
          return { committed: false };
        }
        return {
          committed: true,
          ...(row.started_event_seq != null
            ? { startedEventSeq: Number(row.started_event_seq) }
            : {}),
          committedAt: nowDate,
          ...(fusedContextSnapshot
            ? { persistedContextSnapshot: fusedContextSnapshot }
            : {}),
        };
      },
    ),
  );
}
