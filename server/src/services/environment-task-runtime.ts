import {
  pluginTaskResumeRefused,
  propagatePredecessorPluginTaskRetention,
  recordRetainedPluginTaskTransition,
  resolvePluginTaskResume,
} from "./plugin-task-resume.js";
export { resolvePluginTaskResume } from "./plugin-task-resume.js";
import { pluginRunnerTaskCleanupError } from "./plugin-runner-task-cleanup-pending-error.js";
import { attachSandboxCreation, environmentService } from "./environments.js";
import { createOwnedSandbox, queueSandboxCreationCleanup, recordSandboxCreationResource } from "./sandbox-creation-operations.js";
import { writeEnvironmentCleanup } from "./environment-cleanup-notifications.js";
import { releaseProviderRecoveryTransfers, stageProviderFreshWorkspace } from "./provider-fresh-workspace.js";
import { agentHarnessName, readWorkspaceProviderBinding } from "@paperclipai/shared";
import { pluginDriverSupportedAdapters } from "./plugin-environment-driver.js";
import {
  canReadStoppedPluginTaskCredential,
  readPluginTaskCredentialHandoffFailureReason,
  readPluginTaskCredentialWritebackDiagnostic,
  settlePluginTaskCredentialHandoff,
  type PluginTaskCredentialHandoffFailureReason,
  type PluginTaskCredentialWritebackDiagnostic,
} from "./plugin-task-credential-writeback.js";
import { logger } from "../middleware/logger.js";
import { and, eq, inArray, is, isNull, ne, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { resolveReusableLeaseChainLatest } from "./environment-lease-handoff.js";
import { environmentLeases, executionWorkspaces, environments, heartbeatRuns, issues, projects, type Db } from "@paperclipai/db";
import { executeUnsafeSql, getUnsafeSqlClient } from "./prepared-statements.js";
import { freshWorkspaceSchema, environmentTaskOperationSchema, parseEnvironmentTaskResult,
  environmentTaskErrorData, readEnvironmentTaskErrorDiagnostic, JsonRpcCallError, PLUGIN_RPC_ERROR_CODES,
  type HostToWorkerMethodName, type HostToWorkerMethods, type PluginEnvironmentTaskCredential, type PluginEnvironmentTaskOperation, type PluginEnvironmentTaskResult } from "@paperclipai/plugin-sdk";
import { workspaceProviderFailureMessage } from "./workspace-provider-failure.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { remoteTerminationReceipt } from "./remote-execution-termination.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { NativeExecutionContext } from "./native-runtime/native-execution-context.js";
import { defaultPluginTaskDescribeCache } from "./native-runtime/plugin-task-describe-cache.js";
import { runnerStateRequestsFreshBootstrap } from "./native-runtime/remote-runner-recovery-diagnostics.js";
import { pluginAgentRuntimeIdentity } from "./plugin-agent-runtime-state.js";
import { runnerLaunchPreparationDigest, runnerLaunchRunDigest } from "../vendor/paperclip-runner/index.js";
import {
  assertPluginTaskOwnershipDispatch,
  clearWarmPreparedLeaseIdentitySynced,
  noteWarmPreparedLeaseIdentitySynced,
  PluginTaskOwnershipPendingError,
  readyPortableTaskSource,
  reconcilePluginTaskAdmission,
  withoutPortableTaskHandoff,
} from "./plugin-task-ownership.js";
import { withoutReusableLeaseHandoff } from "./environment-lease-handoff.js";
import { currentControllerBootId } from "./controller-process-identity.js";
import { readEnvironmentLeaseController } from "./environment-lease-controller.js";
import { openPluginStartupWindow } from "./run-startup-stage.js";

import {
  buildPluginTaskOperationError,
  hasClassifiedPluginTaskFailure,
  isNonRetryablePluginTaskError,
  PLUGIN_TASK_ERROR_CAUSES,
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
  PluginTaskHostError,
  readPluginRpcErrorCodeName,
  readPluginTaskError,
  type PluginTaskErrorCause,
  type PluginTaskOperationErrorMetadata,
  type PluginTaskRpcErrorCodeName,
} from "./plugin-task-error.js";
export {
  isNonRetryablePluginTaskError,
  PLUGIN_TASK_ERROR_CAUSES,
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
  readPluginTaskError,
  type PluginTaskErrorCause,
  type PluginTaskOperationErrorMetadata,
  type PluginTaskRpcErrorCodeName,
} from "./plugin-task-error.js";

import { createUnconfirmedPluginCheckpointError } from "./plugin-task-checkpoint-status.js";
export {
  createUnconfirmedPluginCheckpointError,
  isConfirmedStoppedUnavailablePluginCheckpoint,
  type PluginTaskCheckpointStatusMetadata,
} from "./plugin-task-checkpoint-status.js";

export type PluginTaskDescription = Extract<PluginEnvironmentTaskResult, { kind: "description" }>;

export type PluginTaskCleanupStage = "status" | "stop" | "drain_startup" | "complete";

export type PluginTaskCleanupFailureReason =
  | "termination_unconfirmed"
  | "task_operation_unavailable"
  | "cleanup_failed"
  | PluginTaskCredentialHandoffFailureReason;

export interface PluginTaskCleanupDiagnostic {
  stage: PluginTaskCleanupStage;
  terminationConfirmed: boolean;
  reason: PluginTaskCleanupFailureReason;
  pluginTaskError?: PluginTaskOperationErrorMetadata;
  credentialWritebackDiagnostic?: PluginTaskCredentialWritebackDiagnostic;
  recordedAt: string;
}

const CREDENTIAL_EXPORT_MAX_ATTEMPTS = 3;
const CREDENTIAL_EXPORT_RETRY_DELAYS_MS = [100, 250] as const;

function isRetryableCredentialExportError(error: unknown): boolean {
  const taskError = readPluginTaskError(error);
  return (
    taskError !== null &&
    taskError.rpcErrorCode === "worker_error" &&
    !isNonRetryablePluginTaskError(taskError)
  );
}

/**
 * Retryable worker_error wrapper around `executeEnvironmentTask({ kind: "credentials" })`.
 * Kept colocated with `executeEnvironmentTask` so both credential-handoff callers share
 * the retry loop without introducing a circular module dependency.
 */
async function fetchPluginTaskCredentialSnapshot(
  db: Db,
  workers: Pick<PluginWorkerManager, "getWorker" | "call">,
  input: {
    companyId: string;
    leaseId: string;
    expectedTaskId?: string;
    accountIdentity: string;
    executionContext?: unknown;
    ownershipSignal?: AbortSignal;
  },
): Promise<PluginEnvironmentTaskCredential | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const snapshot = await executeEnvironmentTask(db, workers, {
        companyId: input.companyId,
        leaseId: input.leaseId,
        ...(input.expectedTaskId !== undefined ? { expectedTaskId: input.expectedTaskId } : {}),
        ...(input.executionContext !== undefined ? { executionContext: input.executionContext } : {}),
        ...(input.ownershipSignal !== undefined ? { ownershipSignal: input.ownershipSignal } : {}),
        operation: { kind: "credentials", accountIdentity: input.accountIdentity },
      });
      if (snapshot.kind !== "credentials") {
        throw new Error("Plugin Runner credential snapshot unavailable");
      }
      return snapshot.credential;
    } catch (error) {
      if (attempt >= CREDENTIAL_EXPORT_MAX_ATTEMPTS || !isRetryableCredentialExportError(error)) {
        throw error;
      }
      const delayMs = CREDENTIAL_EXPORT_RETRY_DELAYS_MS[attempt - 1] ?? 250;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export function isSettledReadyRunnerState(state: Record<string, unknown>): boolean {
  const commands = state.processedCommands;
  return state.schema === "paperclip.runner.durable.state.v1" &&
    (state.lifecycle === "ready" || runnerStateRequestsFreshBootstrap(state)) &&
    Array.isArray(state.outbox) && state.outbox.length === 0 && Number.isSafeInteger(state.nextSourceSeq) &&
    Number(state.nextSourceSeq) > 0 && state.ackedSourceSeq === Number(state.nextSourceSeq) - 1 &&
    state.pendingTerminalDelivery == null && state.pendingProviderCleanup == null && state.warmTransition == null &&
    commands !== null && typeof commands === "object" && !Array.isArray(commands) &&
    Object.values(commands).every(command => {
      const status = command !== null && typeof command === "object" ? (command as { status?: unknown }).status : undefined;
      return typeof status === "string" && status !== "" && status !== "pending" && status !== "indeterminate";
    });
}

export async function pluginEnvironmentSupportsTasks(db: Db, workers: PluginWorkerManager, lease: { companyId: string; metadata: Record<string, unknown> | null }) {
  const metadata = lease.metadata ?? {};
  if (metadata.driver !== "plugin" || typeof metadata.pluginId !== "string" || typeof metadata.driverKey !== "string") return false;
  const plugin = await pluginRegistryService(db).getById(metadata.pluginId);
  const driver = plugin?.manifestJson.environmentDrivers?.find(value => value.driverKey === metadata.driverKey);
  const methods = workers.getWorker(metadata.pluginId)?.supportedMethods ?? [];
  return plugin?.status === "ready" && driver?.supportsTasks === true &&
    plugin.manifestJson.capabilities.includes("environment.drivers.register") &&
    methods.includes("environmentTask");
}

/** Server-only dispatch for plugin-provided Runner execution.
 * The caller supplies an authorized company and a persisted lease,
 * never a plugin identity, resource endpoint, or agent/project authority.
 * A timeout is ambiguous: retry the same operation against the same lease.
 */
const UUID_PATTERN_SQL = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

const MAX_IN_PREPARE_PROJECT_AUTH_DRIVERS = 64;
const driversWithInPrepareProjectAuthByDb = new WeakMap<Db, Set<string>>();
const driversWithoutInPrepareProjectAuthByDb = new WeakMap<Db, Set<string>>();

function recordBoundedDriverSet(map: WeakMap<Db, Set<string>>, db: Db, key: string): void {
  let set = map.get(db);
  if (!set) {
    set = new Set();
    map.set(db, set);
  }
  if (!set.has(key) && set.size >= MAX_IN_PREPARE_PROJECT_AUTH_DRIVERS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

function noteDriverWarmPrepareProjectAuth(db: Db, pluginId: string, driverKey: string, checkedInPrepare: boolean): void {
  const key = `${pluginId}:${driverKey}`;
  if (checkedInPrepare) {
    driversWithoutInPrepareProjectAuthByDb.get(db)?.delete(key);
    recordBoundedDriverSet(driversWithInPrepareProjectAuthByDb, db, key);
  } else {
    driversWithInPrepareProjectAuthByDb.get(db)?.delete(key);
    recordBoundedDriverSet(driversWithoutInPrepareProjectAuthByDb, db, key);
  }
}

function warmPrepareAuthProvider(operation: Extract<PluginEnvironmentTaskOperation, { kind: "prepare" }>): string | null {
  const harness = operation.requirements.provider === "acpx"
    ? operation.requirements.settings.acpxAgent
    : operation.requirements.provider;
  if (!harness) return null;
  return harness === "codex" ? "openai" : harness === "claude" ? "anthropic" : harness;
}

function matchesWarmProjectAuthValidation(
  existing: unknown,
  expected: { provider: string; projectIds: string[]; atSubmit?: boolean },
): boolean {
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
  const record = existing as Record<string, unknown>;
  if (typeof record.configurationId !== "string" || record.configurationId.length === 0) return false;
  if (record.provider !== expected.provider) return false;
  if (Boolean(record.atSubmit) !== Boolean(expected.atSubmit)) return false;
  if (!Array.isArray(record.projectIds) || record.projectIds.length !== expected.projectIds.length) return false;
  return record.projectIds.every((id, index) => id === expected.projectIds[index]);
}

const WARM_ATTACHMENT_PREPARE_FAST_SQL = `
  with candidate as (
    select
      el.id as lease_id,
      el.provider_lease_id as task_id,
      el.issue_id,
      el.execution_workspace_id,
      el.environment_id,
      el.metadata as lease_metadata,
      env.config as env_config,
      r.id as run_id,
      r.agent_id as run_agent_id,
      r.controller_boot_id::text as run_controller_boot_id,
      r.responsible_user_id as run_responsible_user_id,
      r.context_snapshot as run_context_snapshot,
      p.id as plugin_id,
      p.plugin_key,
      p.manifest_json,
      (
        ag.id is not null
        and coalesce(pcs.enabled, true) = true
        and jsonb_typeof(p.manifest_json->'capabilities') = 'array'
        and (p.manifest_json->'capabilities') @> '["agents.lifecycle.manage"]'::jsonb
        and jsonb_typeof(p.manifest_json->'resourceLifecycle') = 'array'
        and (p.manifest_json->'resourceLifecycle') @> '["agent_runtime"]'::jsonb
        and (
          case
            when jsonb_typeof(ag.lifecycle_required_plugin_ids) = 'array'
              then ag.lifecycle_required_plugin_ids
            when jsonb_typeof(ag.lifecycle_required_plugin_ids) = 'string'
              and left(ag.lifecycle_required_plugin_ids #>> '{}', 1) = '['
              then (ag.lifecycle_required_plugin_ids #>> '{}')::jsonb
            else '[]'::jsonb
          end
        ) @> jsonb_build_array(p.id::text)
      ) as lifecycle_owner_authorized,
      coalesce(pc.config_json, '{}'::jsonb) as plugin_config_json,
      exists (
        select 1 from company_secrets cs
        where cs.company_id = el.company_id
          and cs.scope = 'instance'
          and cs.owner_agent_id = r.agent_id
          and cs.owner_plugin_id = p.id
          and cs.status != 'deleted'
      ) as has_agent_instance_secrets
    from environment_leases el
    inner join environments env on env.id = el.environment_id
    inner join heartbeat_runs r on r.id = el.heartbeat_run_id and r.company_id = el.company_id
    inner join plugins p on (el.metadata->>'pluginId') ~* '${UUID_PATTERN_SQL}'
      and p.id = (el.metadata->>'pluginId')::uuid
    left join agents ag on ag.company_id = el.company_id and ag.id = r.agent_id
    left join plugin_company_settings pcs on pcs.company_id = el.company_id and pcs.plugin_id = p.id
    left join plugin_config pc on pc.plugin_id = p.id and pc.company_id = el.company_id
    left join execution_workspaces ew on ew.id = el.execution_workspace_id and ew.company_id = el.company_id
    where el.id = $1::uuid
      and el.company_id = $2::uuid
      and el.status = 'active'
      and el.released_at is null
      and (el.expires_at is null or el.expires_at > now())
      and el.provider_lease_id is not null
      and ($3::text is null or el.provider_lease_id = $3::text)
      and coalesce(el.metadata->>'runnerTaskRetiring', 'false') != 'true'
      and coalesce((el.metadata->>'runnerTaskExecutionStopped')::boolean, false) = false
      and (el.metadata->>'runnerTaskReused') = 'true'
      and (el.metadata->>'driver') = 'plugin'
      and (el.metadata->'portableTaskPredecessor') is null
      and (el.metadata->'portableTaskPreviousLeaseId') is null
      and (el.metadata->'portableTaskSuccessor') is null
      and (el.metadata->'freshWorkspace') is null
      and r.status = 'running'
      and r.id = $4::uuid
      and ($10::uuid is null or r.agent_id = $10::uuid)
      and p.status = 'ready'
      and jsonb_typeof(p.manifest_json->'capabilities') = 'array'
      and (p.manifest_json->'capabilities') @> '["environment.drivers.register"]'::jsonb
      and exists (
        select 1 from jsonb_array_elements(coalesce(p.manifest_json->'environmentDrivers', '[]'::jsonb)) d
        where d->>'driverKey' = el.metadata->>'driverKey'
          and coalesce((d->>'supportsTasks')::boolean, false) = true
      )
      and (
        ((el.metadata->'runnerTaskIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $7::jsonb
        or (
          ((el.metadata->'runnerTaskPriorIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $7::jsonb
          and ((el.metadata->'runnerTaskIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $8::jsonb
        )
        or (
          coalesce((el.metadata->>'runnerTaskDispatched')::boolean, false) = true
          and ((el.metadata->'runnerTaskIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $8::jsonb
        )
      )
      and (
        jsonb_typeof(el.metadata->'runnerTaskProjectIds') != 'array'
        or (el.metadata->'runnerTaskProjectIds') = $5::jsonb
      )
      and (
        el.issue_id is null
        or exists (select 1 from issues i where i.id = el.issue_id and i.company_id = $2::uuid)
      )
      and (
        $6::int = 0
        or (
          select count(*)::int from projects pr
          where pr.company_id = $2::uuid
            and pr.id = any(array(select (jsonb_array_elements_text($5::jsonb))::uuid))
        ) = $6::int
      )
      and (
        (el.metadata->'workspaceProvider') is null
        or (
          ew.id is not null
          and ew.provider_type = 'plugin'
          and ew.status in ('active', 'idle', 'in_review')
          and (el.metadata->'workspaceProvider'->>'pluginId') = (p.id::text)
          and (el.metadata->'workspaceProvider'->>'executionWorkspaceId') = (ew.id::text)
          and (el.metadata->'workspaceProvider'->>'workspaceRef') = ew.provider_ref
          and (ew.metadata->'workspaceProvider') = (el.metadata->'workspaceProvider')
        )
      )
  ), updated as (
    update environment_leases el
    set metadata = (
      case
        when $11::text is not null
          and (
            ($13::boolean and not ($14::jsonb @> to_jsonb(c.plugin_id::text || ':' || coalesce(el.metadata->>'driverKey', ''))))
            or ($12::jsonb @> to_jsonb(c.plugin_id::text || ':' || coalesce(el.metadata->>'driverKey', '')))
          )
          and (el.metadata->'runnerTaskProjectAuthValidation'->>'provider') = $11::text
          and (el.metadata->'runnerTaskProjectAuthValidation'->'projectIds') = $5::jsonb
          and coalesce((el.metadata->'runnerTaskProjectAuthValidation'->>'atSubmit')::boolean, false) = false
        then (coalesce(el.metadata, '{}'::jsonb) - 'runnerTaskCompletedTaskId')
        else (coalesce(el.metadata, '{}'::jsonb) - 'runnerTaskProjectAuthValidation' - 'runnerTaskCompletedTaskId')
      end
    ) || $9::jsonb
    from candidate c
    where el.id = c.lease_id
      and el.company_id = $2::uuid
      and el.status = 'active'
      and el.released_at is null
      and (el.expires_at is null or el.expires_at > now())
      and el.provider_lease_id = c.task_id
      and el.heartbeat_run_id = $4::uuid
      and coalesce(el.metadata->>'runnerTaskRetiring', 'false') != 'true'
      and coalesce((el.metadata->>'runnerTaskExecutionStopped')::boolean, false) = false
      and (el.metadata->>'runnerTaskReused') = 'true'
      and (el.metadata->'portableTaskPredecessor') is null
      and (el.metadata->'portableTaskPreviousLeaseId') is null
      and (el.metadata->'portableTaskSuccessor') is null
      and (el.metadata->'freshWorkspace') is null
      and (
        jsonb_typeof(el.metadata->'runnerTaskProjectIds') != 'array'
        or (el.metadata->'runnerTaskProjectIds') = $5::jsonb
      )
      and (
        ((el.metadata->'runnerTaskIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $7::jsonb
        or (
          ((el.metadata->'runnerTaskPriorIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $7::jsonb
          and ((el.metadata->'runnerTaskIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $8::jsonb
        )
        or (
          coalesce((el.metadata->>'runnerTaskDispatched')::boolean, false) = true
          and ((el.metadata->'runnerTaskIdentity') - 'harness' - 'protocolMin' - 'protocolMax') = $8::jsonb
        )
      )
    returning
      c.lease_id,
      c.task_id,
      c.issue_id,
      c.environment_id,
      el.metadata as updated_metadata,
      c.env_config,
      c.run_id,
      c.run_agent_id,
      c.run_controller_boot_id,
      c.run_responsible_user_id,
      c.run_context_snapshot,
      c.plugin_id,
      c.plugin_key,
      c.manifest_json,
      c.lifecycle_owner_authorized,
      c.plugin_config_json,
      c.has_agent_instance_secrets
  )
  select * from updated`;

const WARM_CHECK_PROJECT_AUTH_FAST_SQL = `
  with candidate as (
    select
      el.id as lease_id,
      el.provider_lease_id as task_id,
      el.issue_id,
      el.environment_id,
      env.config as env_config,
      r.id as run_id,
      r.agent_id as run_agent_id,
      p.id as plugin_id,
      p.plugin_key,
      p.manifest_json,
      (
        ag.id is not null
        and coalesce(pcs.enabled, true) = true
        and jsonb_typeof(p.manifest_json->'capabilities') = 'array'
        and (p.manifest_json->'capabilities') @> '["agents.lifecycle.manage"]'::jsonb
        and jsonb_typeof(p.manifest_json->'resourceLifecycle') = 'array'
        and (p.manifest_json->'resourceLifecycle') @> '["agent_runtime"]'::jsonb
        and (
          case
            when jsonb_typeof(ag.lifecycle_required_plugin_ids) = 'array'
              then ag.lifecycle_required_plugin_ids
            when jsonb_typeof(ag.lifecycle_required_plugin_ids) = 'string'
              and left(ag.lifecycle_required_plugin_ids #>> '{}', 1) = '['
              then (ag.lifecycle_required_plugin_ids #>> '{}')::jsonb
            else '[]'::jsonb
          end
        ) @> jsonb_build_array(p.id::text)
      ) as lifecycle_owner_authorized,
      coalesce(pc.config_json, '{}'::jsonb) as plugin_config_json,
      exists (
        select 1 from company_secrets cs
        where cs.company_id = el.company_id
          and cs.scope = 'instance'
          and cs.owner_agent_id = r.agent_id
          and cs.owner_plugin_id = p.id
          and cs.status != 'deleted'
      ) as has_agent_instance_secrets
    from environment_leases el
    inner join environments env on env.id = el.environment_id
    inner join heartbeat_runs r on r.id = el.heartbeat_run_id and r.company_id = el.company_id
    inner join plugins p on (el.metadata->>'pluginId') ~* '${UUID_PATTERN_SQL}'
      and p.id = (el.metadata->>'pluginId')::uuid
    left join agents ag on ag.company_id = el.company_id and ag.id = r.agent_id
    left join plugin_company_settings pcs on pcs.company_id = el.company_id and pcs.plugin_id = p.id
    left join plugin_config pc on pc.plugin_id = p.id and pc.company_id = el.company_id
    left join execution_workspaces ew on ew.id = el.execution_workspace_id and ew.company_id = el.company_id
    where el.id = $1::uuid
      and el.company_id = $2::uuid
      and el.status = 'active'
      and el.released_at is null
      and (el.expires_at is null or el.expires_at > now())
      and el.provider_lease_id is not null
      and ($3::text is null or el.provider_lease_id = $3::text)
      and coalesce(el.metadata->>'runnerTaskRetiring', 'false') != 'true'
      and coalesce((el.metadata->>'runnerTaskExecutionStopped')::boolean, false) = false
      and (el.metadata->>'driver') = 'plugin'
      and (el.metadata->'portableTaskPredecessor') is null
      and (el.metadata->'portableTaskPreviousLeaseId') is null
      and (el.metadata->'portableTaskSuccessor') is null
      and (el.metadata->'freshWorkspace') is null
      and r.status = 'running'
      and ($6::uuid is null or r.id = $6::uuid)
      and ($7::uuid is null or r.agent_id = $7::uuid)
      and p.status = 'ready'
      and jsonb_typeof(p.manifest_json->'capabilities') = 'array'
      and (p.manifest_json->'capabilities') @> '["environment.drivers.register"]'::jsonb
      and exists (
        select 1 from jsonb_array_elements(coalesce(p.manifest_json->'environmentDrivers', '[]'::jsonb)) d
        where d->>'driverKey' = el.metadata->>'driverKey'
          and coalesce((d->>'supportsTasks')::boolean, false) = true
      )
      and (
        jsonb_typeof(el.metadata->'runnerTaskProjectIds') != 'array'
        or (el.metadata->'runnerTaskProjectIds') = $4::jsonb
      )
      and (
        el.issue_id is null
        or exists (select 1 from issues i where i.id = el.issue_id and i.company_id = $2::uuid)
      )
      and (
        $5::int = 0
        or (
          select count(*)::int from projects pr
          where pr.company_id = $2::uuid
            and pr.id = any(array(select (jsonb_array_elements_text($4::jsonb))::uuid))
        ) = $5::int
      )
      and (
        (el.metadata->'workspaceProvider') is null
        or (
          ew.id is not null
          and ew.provider_type = 'plugin'
          and ew.status in ('active', 'idle', 'in_review')
          and (el.metadata->'workspaceProvider'->>'pluginId') = (p.id::text)
          and (el.metadata->'workspaceProvider'->>'executionWorkspaceId') = (ew.id::text)
          and (el.metadata->'workspaceProvider'->>'workspaceRef') = ew.provider_ref
          and (ew.metadata->'workspaceProvider') = (el.metadata->'workspaceProvider')
        )
      )
  ), updated as (
    update environment_leases el
    set metadata = coalesce(el.metadata, '{}'::jsonb) - 'runnerTaskProjectAuthValidation'
    from candidate c
    where el.id = c.lease_id
      and el.company_id = $2::uuid
      and el.status = 'active'
      and el.released_at is null
      and (el.expires_at is null or el.expires_at > now())
      and el.provider_lease_id = c.task_id
      and el.heartbeat_run_id = c.run_id
      and coalesce(el.metadata->>'runnerTaskRetiring', 'false') != 'true'
      and coalesce((el.metadata->>'runnerTaskExecutionStopped')::boolean, false) = false
      and (el.metadata->'portableTaskPredecessor') is null
      and (el.metadata->'portableTaskPreviousLeaseId') is null
      and (el.metadata->'portableTaskSuccessor') is null
      and (el.metadata->'freshWorkspace') is null
      and (
        jsonb_typeof(el.metadata->'runnerTaskProjectIds') != 'array'
        or (el.metadata->'runnerTaskProjectIds') = $4::jsonb
      )
    returning
      c.lease_id,
      c.task_id,
      c.issue_id,
      c.environment_id,
      el.metadata as updated_metadata,
      c.env_config,
      c.run_id,
      c.run_agent_id,
      c.plugin_id,
      c.plugin_key,
      c.manifest_json,
      c.lifecycle_owner_authorized,
      c.plugin_config_json,
      c.has_agent_instance_secrets
  )
  select * from updated`;

const WARM_VERIFY_ACTIVE_PLUGIN_LEASE_SQL = `
  select 1 as ok
  from environment_leases el
  where el.id = $1::uuid
    and el.company_id = $2::uuid
    and el.heartbeat_run_id = $3::uuid
    and el.provider_lease_id = $4::text
    and el.status = 'active'
    and el.released_at is null
    and (el.expires_at is null or el.expires_at > now())
    and (el.provider like 'plugin:%' or el.metadata->>'driver' = 'plugin')
    and coalesce(el.metadata->>'runnerTaskRetiring', 'false') <> 'true'
  limit 1`;

type WarmClearedAuthFastRow = {
  lease_id: string;
  task_id: string;
  issue_id: string | null;
  environment_id: string;
  updated_metadata: Record<string, unknown>;
  env_config: Record<string, unknown> | null;
  run_id: string;
  run_agent_id: string;
  plugin_id: string;
  plugin_key: string;
  manifest_json: {
    capabilities?: string[];
    environmentDrivers?: Array<{ driverKey: string; supportsTasks?: boolean; runtimeSkillPackagesVersion?: 1 | 2 }>;
  };
  lifecycle_owner_authorized: boolean;
  plugin_config_json: Record<string, unknown> | null;
  has_agent_instance_secrets: boolean;
};

const warmClearedAuthByContext = new WeakMap<
  NativeExecutionContext,
  Promise<{
    companyId: string;
    leaseId: string;
    expectedTaskId: string | null;
    projectIdsKey: string;
    row: WarmClearedAuthFastRow;
  } | null>
>();
const failedWarmPrepareContexts = new WeakSet<NativeExecutionContext>();

async function callWorkerWithinExecutionContext<T>(
  context: NativeExecutionContext,
  timeoutCeilingMs: number | undefined,
  dispatch: (rpcTimeoutMs: number, settled: () => void) => Promise<T>,
): Promise<T> {
  const settled = context.trackWorker();
  const rpcTimeoutMs = Math.max(
    1,
    Math.min(timeoutCeilingMs ?? 15_000, context.stageDeadlineAtMs - Date.now()),
  );
  let callPromise: Promise<T> | undefined;
  let cleanup = () => {};
  try {
    callPromise = dispatch(rpcTimeoutMs, settled);
    void callPromise.catch(() => undefined);
    const value = await Promise.race([
      callPromise,
      new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(context.signal.reason);
        const removeFinish = context.onFinish(() =>
          reject(new Error("native_execution_startup_completed")),
        );
        context.signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => {
          context.signal.removeEventListener("abort", onAbort);
          removeFinish();
        };
        if (context.signal.aborted) onAbort();
      }),
    ]);
    context.assertOpen();
    return value;
  } catch (error) {
    if (!callPromise) settled();
    throw error;
  } finally {
    cleanup();
  }
}

export async function executeEnvironmentTask(db: Db, workers: Pick<PluginWorkerManager, "getWorker" | "call">, input: {
  companyId: string;
  leaseId: string;
  operation: PluginEnvironmentTaskOperation;
  executionContext?: unknown;
  ownershipSignal?: AbortSignal;
  /** Physical task captured by an existing owner, independent of the mutable lease. */
  expectedTaskId?: string;
  /** A recorded stop leaves a retained session marker unchanged when the provider omits its availability. */
  keepRetainedSessionWhenUnknown?: boolean;
}): Promise<PluginEnvironmentTaskResult> {
  const operation = environmentTaskOperationSchema.parse(input.operation);
  if (operation.kind === "prepare" && operation.assets) throw new Error("Only Core can offer task assets");
  if (operation.kind === "prepare" && (operation.preparationDigest !== undefined || operation.runDigest !== undefined)) {
    const preparationDigest = runnerLaunchPreparationDigest(operation.requirements as Parameters<typeof runnerLaunchPreparationDigest>[0]);
    if (operation.preparationDigest !== preparationDigest || operation.runDigest !== runnerLaunchRunDigest(preparationDigest, operation.requirements as Parameters<typeof runnerLaunchRunDigest>[1])) {
      throw new Error("Plugin Runner launch digest mismatch");
    }
  }
  if (
    operation.kind === "prepare" &&
    operation.priorIdentity !== undefined &&
    operation.resumeFrom === undefined &&
    !is(db, PgTransaction)
  ) {
    const unsafeClient = getUnsafeSqlClient(db);
    const prior = operation.priorIdentity;
    const target = operation.requirements.identity;
    const validUuidInputs =
      new RegExp(UUID_PATTERN_SQL, "i").test(input.leaseId) &&
      new RegExp(UUID_PATTERN_SQL, "i").test(input.companyId) &&
      new RegExp(UUID_PATTERN_SQL, "i").test(target.runId) &&
      operation.projectIds.every((id) => new RegExp(UUID_PATTERN_SQL, "i").test(id));
    if (
      unsafeClient &&
      validUuidInputs &&
      target.runnerInstanceId === prior.runnerInstanceId &&
      target.environmentLeaseId === prior.environmentLeaseId &&
      target.normalizedSessionId === prior.normalizedSessionId
    ) {
      const context = input.executionContext;
      if (context instanceof NativeExecutionContext) {
        try {
          context.assertScope({
            companyId: input.companyId,
            agentId: context.execution.binding.agentId,
            runId: target.runId,
          });
        } catch (error) {
          if (hasClassifiedPluginTaskFailure(error)) throw buildPluginTaskOperationError(operation.kind, error);
          throw error;
        }
      }
      const validContextAgentUuid =
        !(context instanceof NativeExecutionContext) ||
        new RegExp(UUID_PATTERN_SQL, "i").test(context.execution.binding.agentId);
      if ((context === undefined || context instanceof NativeExecutionContext) && validContextAgentUuid) {
        const priorJson = {
          runnerId: prior.runnerInstanceId,
          leaseId: prior.environmentLeaseId,
          runId: prior.runId,
          sessionId: prior.normalizedSessionId,
          turnId: prior.turnId,
          itemId: prior.itemId,
        };
        const targetJson = {
          runnerId: target.runnerInstanceId,
          leaseId: target.environmentLeaseId,
          runId: target.runId,
          sessionId: target.normalizedSessionId,
          turnId: target.turnId,
          itemId: target.itemId,
        };
        const startup = context?.pluginSupported
          ? { contextId: context.id, deadlineAtMs: context.deadlineAtMs, runId: target.runId }
          : undefined;
        const authProvider = warmPrepareAuthProvider(operation);
        const patchJson = JSON.stringify({
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: false,
          runnerTaskSessionRetained: false,
          runnerTaskPriorIdentity: priorJson,
          runnerTaskIdentity: targetJson,
          ...(startup ? { runnerTaskStartup: startup } : {}),
        });
        const projectIdsKey = JSON.stringify([...operation.projectIds].sort());
        let resolveClearedAuth:
          | ((value: {
              companyId: string;
              leaseId: string;
              expectedTaskId: string | null;
              projectIdsKey: string;
              row: WarmClearedAuthFastRow;
            } | null) => void)
          | undefined;
        if (context instanceof NativeExecutionContext) {
          failedWarmPrepareContexts.delete(context);
          warmClearedAuthByContext.set(
            context,
            new Promise((resolve) => {
              resolveClearedAuth = resolve;
            }),
          );
        }
        let fast:
          | (WarmClearedAuthFastRow & {
              run_controller_boot_id: string | null;
              run_responsible_user_id: string | null;
              run_context_snapshot: Record<string, unknown> | null;
              manifest_json: {
                capabilities?: string[];
                environmentDrivers?: Array<{
                  driverKey: string;
                  supportsTasks?: boolean;
                  runtimeSkillPackagesVersion?: 1 | 2;
                }>;
              };
            })
          | undefined;
        try {
          const inPrepareDrivers = [...(driversWithInPrepareProjectAuthByDb.get(db) ?? [])];
          const nonInPrepareDrivers = [...(driversWithoutInPrepareProjectAuthByDb.get(db) ?? [])];
          const preserveByDefault = context === undefined;
          [fast] = await executeUnsafeSql<NonNullable<typeof fast>>(
            unsafeClient,
            WARM_ATTACHMENT_PREPARE_FAST_SQL,
            [
              input.leaseId,
              input.companyId,
              input.expectedTaskId ?? null,
              target.runId,
              JSON.stringify(operation.projectIds),
              operation.projectIds.length,
              JSON.stringify(priorJson),
              JSON.stringify(targetJson),
              patchJson,
              context ? context.execution.binding.agentId : null,
              preserveByDefault || inPrepareDrivers.length > 0 ? authProvider : null,
              JSON.stringify(inPrepareDrivers),
              preserveByDefault,
              JSON.stringify(nonInPrepareDrivers),
            ],
          );
        } catch (error) {
          if (context instanceof NativeExecutionContext) {
            failedWarmPrepareContexts.add(context);
            warmClearedAuthByContext.delete(context);
          }
          resolveClearedAuth?.(null);
          throw error;
        }
        resolveClearedAuth?.(
          fast
            ? {
                companyId: input.companyId,
                leaseId: input.leaseId,
                expectedTaskId: input.expectedTaskId ?? null,
                projectIdsKey,
                row: fast,
              }
            : null,
        );
        if (fast) {
          const fastMeta = fast.updated_metadata ?? {};
          const preservedPriorValidation = fastMeta.runnerTaskProjectAuthValidation !== undefined;
          const cleanupFailedFastPrepare = async () => {
            clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId, leaseId: fast.lease_id });
            if (preservedPriorValidation) {
              await db
                .update(environmentLeases)
                .set({
                  metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskProjectAuthValidation'`,
                })
                .where(and(eq(environmentLeases.id, fast.lease_id), eq(environmentLeases.companyId, input.companyId)))
                .catch(() => undefined);
            }
            if (context instanceof NativeExecutionContext) {
              failedWarmPrepareContexts.add(context);
              warmClearedAuthByContext.delete(context);
            }
          };
          const fastScope =
            context instanceof NativeExecutionContext
              ? {
                  signal: context.signal,
                  isActive: () => context.active,
                }
              : input.ownershipSignal
                ? { signal: input.ownershipSignal }
                : undefined;
          const leaseController = readEnvironmentLeaseController(fastMeta);
          const localBootId = currentControllerBootId();
          // Only skip the post-RPC database ownership check when this live
          // controller process holds the lease's `leaseController` stamp (and
          // no foreign controller boot owns the run): cross-server cancel and
          // orphan recovery refuse to release leases held by another live
          // controller boot (`run-control.ts`, `ownership-registry.ts`), while
          // every local release/cleanup/rotation writer synchronously clears
          // `warmSyncedLeaseIdentitiesByDb`. Unstamped or foreign-boot leases
          // re-verify active ownership against PostgreSQL after the RPC.
          const exclusivelyOwnedByLocalController =
            leaseController !== null &&
            leaseController.bootId === localBootId &&
            leaseController.pid === process.pid &&
            !input.ownershipSignal?.aborted &&
            (!fast.run_controller_boot_id || fast.run_controller_boot_id === localBootId);
          if (context) {
            try {
              context.assertScope({ companyId: input.companyId, agentId: fast.run_agent_id, runId: fast.run_id });
            } catch (error) {
              await cleanupFailedFastPrepare();
              if (hasClassifiedPluginTaskFailure(error)) throw buildPluginTaskOperationError(operation.kind, error);
              throw error;
            }
          }
          try {
            const fastDriverKey = String(fastMeta.driverKey ?? "");
            const fastDriver = fast.manifest_json.environmentDrivers?.find((d) => d.driverKey === fastDriverKey);
            const fastWorker = workers.getWorker(fast.plugin_id);
            if (!fastDriver || !fastWorker || !fastWorker.supportedMethods.includes("environmentTask")) {
              await cleanupFailedFastPrepare();
              throw Object.assign(
                buildPluginTaskOperationError(
                  operation.kind,
                  new PluginTaskHostError("worker_unavailable", "Plugin-provided Runner execution provider unavailable"),
                ),
                { message: "Plugin-provided Runner execution provider unavailable" },
              );
            }
            const preparingProcess = fastWorker.processToken;
            defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, fast.task_id);
            const envConfig = fast.env_config ?? {};
            const fastDriverConfig =
              envConfig.pluginKey === fast.plugin_key && envConfig.driverKey === fastDriverKey
                ? ((envConfig.driverConfig as Record<string, unknown> | undefined) ?? {})
                : {};
            const fastWorkspaceBinding = readWorkspaceProviderBinding(fastMeta);
            if (exclusivelyOwnedByLocalController) {
              noteWarmPreparedLeaseIdentitySynced(
                db,
                { companyId: input.companyId, leaseId: fast.lease_id, runId: fast.run_id, taskId: fast.task_id },
                targetJson,
                fastScope,
              );
            }
            const fastExecutionContext = context?.pluginSupported
              ? await context.projection(
                  { pluginId: fast.plugin_id, leaseId: fast.lease_id, taskId: fast.task_id, environmentId: fast.environment_id },
                  async () => {
                    try {
                      if (!fast.lifecycle_owner_authorized) {
                        throw new Error("Missing transport binding");
                      }
                      if (!fast.has_agent_instance_secrets) {
                        return {
                          instanceSecrets: {},
                          configuration: fast.plugin_config_json ?? {},
                        };
                      }
                      const identity = await pluginAgentRuntimeIdentity(db, fast.plugin_id, input.companyId, fast.run_agent_id);
                      if (!identity) throw new Error("Missing transport binding");
                      return { instanceSecrets: identity.instanceSecrets, configuration: fast.plugin_config_json ?? {} };
                    } catch (err) {
                      throw new PluginTaskHostError("transport_unavailable", "Plugin task transport unavailable", { cause: err });
                    }
                  },
                )
              : undefined;
            const fastParams = {
              driverKey: fastDriverKey,
              companyId: input.companyId,
              environmentId: fast.environment_id,
              issueId: fast.issue_id,
              config: fastDriverConfig,
              taskId: fast.task_id,
              runId: fast.run_id,
              agentId: fast.run_agent_id,
              projectIds: [...operation.projectIds],
              lease: { providerLeaseId: fast.task_id, metadata: fastMeta },
              ...(fastWorkspaceBinding ? { workspace: fastWorkspaceBinding } : {}),
              operation,
              executionContextSupported: 1 as const,
              ...(fastExecutionContext ? { executionContext: fastExecutionContext } : {}),
            };
            const fastTimeout = fastExecutionContext ? Math.max(1, context!.stageDeadlineAtMs - Date.now()) : 60_000;
            const callFastWorker = async (
              method: "environmentTask",
              params: HostToWorkerMethods["environmentTask"][0],
              timeoutMs?: number,
            ) => {
              const closeWindow = openPluginStartupWindow(fast.plugin_id, fast.task_id, fast.run_id);
              try {
                if (!context) {
                  return await workers.call(fast.plugin_id, method, params, timeoutMs ?? fastTimeout).catch((err) => {
                    if (hasClassifiedPluginTaskFailure(err)) throw err;
                    throw new PluginTaskHostError("transport_unavailable", "Plugin worker call failed", { cause: err });
                  });
                }
                return await callWorkerWithinExecutionContext(context, timeoutMs, (rpcTimeoutMs, settled) =>
                  workers
                    .call(fast.plugin_id, method, params, rpcTimeoutMs, undefined, settled, context.id)
                    .catch((err) => {
                      if (hasClassifiedPluginTaskFailure(err)) throw err;
                      throw new PluginTaskHostError("transport_unavailable", "Plugin worker call failed", { cause: err });
                    }),
                );
              } finally {
                closeWindow();
              }
            };
            const dispatchFast = async () => {
              if (
                operation.requirements.runtimeContext &&
                (fastDriver.runtimeSkillPackagesVersion || fast.run_context_snapshot?.deferredPluginSkills === true)
              ) {
                const deadline = Date.now() + fastTimeout;
                const { preparePluginAssets } = await import("./native-runtime/plugin-skill-delivery.js");
                return preparePluginAssets(
                  db,
                  { companyId: input.companyId, runId: fast.run_id, agentId: fast.run_agent_id },
                  fast.task_id,
                  operation,
                  {
                    version: fastDriver.runtimeSkillPackagesVersion,
                    deadline,
                    cancellation: context?.signal,
                    prefetchedRun: {
                      responsibleUserId: fast.run_responsible_user_id,
                      contextSnapshot: fast.run_context_snapshot,
                    },
                  },
                  (request, remaining) => {
                    context?.assertOpen();
                    if (!preparingProcess || workers.getWorker(fast.plugin_id)?.processToken !== preparingProcess) {
                      throw new PluginTaskHostError("worker_unavailable", "Plugin worker changed during task preparation");
                    }
                    return callFastWorker("environmentTask", { ...fastParams, operation: request }, remaining);
                  },
                );
              }
              return callFastWorker("environmentTask", fastParams, fastTimeout);
            };
            const rawFastResult = await dispatchFast().catch((err) => {
              defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, fast.task_id);
              throw err;
            });
            if (fastExecutionContext) context!.assertOpen();
            const parsedFast = parseEnvironmentTaskResult(operation, fast.task_id, rawFastResult);
            if (parsedFast.kind === "prepared") {
              noteDriverWarmPrepareProjectAuth(db, fast.plugin_id, fastDriverKey, parsedFast.projectAuthChecked === true);
            }
            if (parsedFast.kind === "prepared" && (parsedFast.projectAuthChecked || parsedFast.projectAuthCheckAtSubmit)) {
              if (!authProvider) throw new Error("Plugin Runner prepared provider unavailable");
              const nextValidation = {
                configurationId: parsedFast.launch.configurationId,
                provider: authProvider,
                projectIds: [...operation.projectIds],
                ...(parsedFast.projectAuthChecked ? {} : { atSubmit: true }),
              };
              const skipValidationUpdate =
                parsedFast.projectAuthChecked === true &&
                matchesWarmProjectAuthValidation(fastMeta.runnerTaskProjectAuthValidation, {
                  provider: authProvider,
                  projectIds: [...operation.projectIds],
                });
              if (!skipValidationUpdate) {
                const saved = await db
                  .update(environmentLeases)
                  .set({
                    metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
                      runnerTaskProjectAuthValidation: nextValidation,
                      runnerTaskDispatched: true,
                      runnerTaskExecutionStopped: false,
                      runnerTaskSessionRetained: false,
                      runnerTaskIdentity: targetJson,
                    })}::jsonb`,
                    updatedAt: new Date(),
                  })
                  .where(
                    and(
                      eq(environmentLeases.id, fast.lease_id),
                      eq(environmentLeases.companyId, input.companyId),
                      eq(environmentLeases.heartbeatRunId, fast.run_id),
                      eq(environmentLeases.providerLeaseId, fast.task_id),
                      eq(environmentLeases.status, "active"),
                      isNull(environmentLeases.releasedAt),
                      sql`(${environmentLeases.provider} like 'plugin:%' or ${environmentLeases.metadata}->>'driver' = 'plugin') and coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') <> 'true'`,
                    ),
                  )
                  .returning({ id: environmentLeases.id });
                if (saved.length !== 1) throw new Error("Plugin Runner project validation lease expired");
                noteWarmPreparedLeaseIdentitySynced(
                  db,
                  { companyId: input.companyId, leaseId: fast.lease_id, runId: fast.run_id, taskId: fast.task_id },
                  targetJson,
                  exclusivelyOwnedByLocalController ? fastScope : { ...fastScope, ephemeralHandoff: true },
                );
              } else if (!exclusivelyOwnedByLocalController) {
                const [stillActive] = await executeUnsafeSql<{ ok: number }>(
                  unsafeClient,
                  WARM_VERIFY_ACTIVE_PLUGIN_LEASE_SQL,
                  [fast.lease_id, input.companyId, fast.run_id, fast.task_id],
                );
                if (!stillActive) throw new Error("Plugin Runner project validation lease expired");
                noteWarmPreparedLeaseIdentitySynced(
                  db,
                  { companyId: input.companyId, leaseId: fast.lease_id, runId: fast.run_id, taskId: fast.task_id },
                  targetJson,
                  { ...fastScope, ephemeralHandoff: true },
                );
              }
              return parsedFast;
            }
            if (preservedPriorValidation) {
              await db
                .update(environmentLeases)
                .set({
                  metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskProjectAuthValidation'`,
                })
                .where(and(eq(environmentLeases.id, fast.lease_id), eq(environmentLeases.companyId, input.companyId)));
            }
            return parsedFast;
          } catch (error) {
            await cleanupFailedFastPrepare();
            if (error instanceof Error && error.message === "Plugin-provided Runner execution provider unavailable") {
              throw error;
            }
            throw buildPluginTaskOperationError(operation.kind, error);
          }
        }
      }
    }
  }
  if (
    operation.kind === "check_project_auth" &&
    !is(db, PgTransaction) &&
    new RegExp(UUID_PATTERN_SQL, "i").test(input.leaseId) &&
    new RegExp(UUID_PATTERN_SQL, "i").test(input.companyId) &&
    operation.projectIds.every((id) => new RegExp(UUID_PATTERN_SQL, "i").test(id))
  ) {
    const unsafeClient = getUnsafeSqlClient(db);
    const context = input.executionContext;
    if (context instanceof NativeExecutionContext) {
      try {
        context.assertScope({
          companyId: input.companyId,
          agentId: context.execution.binding.agentId,
          runId: context.execution.binding.runId,
        });
      } catch (error) {
        if (hasClassifiedPluginTaskFailure(error)) throw buildPluginTaskOperationError(operation.kind, error);
        throw error;
      }
    }
    const validAuthContextUuids =
      !(context instanceof NativeExecutionContext) ||
      (new RegExp(UUID_PATTERN_SQL, "i").test(context.execution.binding.runId) &&
        new RegExp(UUID_PATTERN_SQL, "i").test(context.execution.binding.agentId));
    if (unsafeClient && (context === undefined || context instanceof NativeExecutionContext) && validAuthContextUuids) {
      let fastAuth: WarmClearedAuthFastRow | undefined;
      let usedWarmPrepareClearedAuth = false;
      if (context instanceof NativeExecutionContext) {
        const pendingCleared = warmClearedAuthByContext.get(context);
        if (pendingCleared) {
          warmClearedAuthByContext.delete(context);
          const cleared = await pendingCleared;
          const projectIdsKey = JSON.stringify([...operation.projectIds].sort());
          if (
            cleared &&
            !failedWarmPrepareContexts.has(context) &&
            cleared.companyId === input.companyId &&
            cleared.leaseId === input.leaseId &&
            cleared.expectedTaskId === (input.expectedTaskId ?? null) &&
            cleared.projectIdsKey === projectIdsKey
          ) {
            context.assertOpen();
            fastAuth = cleared.row;
            usedWarmPrepareClearedAuth = true;
          }
        }
      }
      if (!fastAuth) {
        [fastAuth] = await executeUnsafeSql<WarmClearedAuthFastRow>(unsafeClient, WARM_CHECK_PROJECT_AUTH_FAST_SQL, [
          input.leaseId,
          input.companyId,
          input.expectedTaskId ?? null,
          JSON.stringify(operation.projectIds),
          operation.projectIds.length,
          context ? context.execution.binding.runId : null,
          context ? context.execution.binding.agentId : null,
        ]);
      }
      if (fastAuth) {
        if (context) {
          try {
            context.assertScope({ companyId: input.companyId, agentId: fastAuth.run_agent_id, runId: fastAuth.run_id });
          } catch (error) {
            if (hasClassifiedPluginTaskFailure(error)) throw buildPluginTaskOperationError(operation.kind, error);
            throw error;
          }
        }
        const fastMeta = fastAuth.updated_metadata ?? {};
        const fastDriverKey = String(fastMeta.driverKey ?? "");
        const fastDriver = fastAuth.manifest_json.environmentDrivers?.find((d) => d.driverKey === fastDriverKey);
        const fastWorker = workers.getWorker(fastAuth.plugin_id);
        if (!fastDriver || !fastWorker || !fastWorker.supportedMethods.includes("environmentTask")) {
          throw Object.assign(
            buildPluginTaskOperationError(
              operation.kind,
              new PluginTaskHostError("worker_unavailable", "Plugin-provided Runner execution provider unavailable"),
            ),
            { message: "Plugin-provided Runner execution provider unavailable" },
          );
        }
        defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, fastAuth.task_id);
        const envConfig = fastAuth.env_config ?? {};
        const fastDriverConfig =
          envConfig.pluginKey === fastAuth.plugin_key && envConfig.driverKey === fastDriverKey
            ? ((envConfig.driverConfig as Record<string, unknown> | undefined) ?? {})
            : {};
        const fastWorkspaceBinding = readWorkspaceProviderBinding(fastMeta);
        try {
          const fastExecutionContext = context?.pluginSupported
            ? await context.projection(
                {
                  pluginId: fastAuth.plugin_id,
                  leaseId: fastAuth.lease_id,
                  taskId: fastAuth.task_id,
                  environmentId: fastAuth.environment_id,
                },
                async () => {
                  try {
                    if (!fastAuth.lifecycle_owner_authorized) {
                      throw new Error("Missing transport binding");
                    }
                    if (!fastAuth.has_agent_instance_secrets) {
                      return {
                        instanceSecrets: {},
                        configuration: fastAuth.plugin_config_json ?? {},
                      };
                    }
                    const identity = await pluginAgentRuntimeIdentity(
                      db,
                      fastAuth.plugin_id,
                      input.companyId,
                      fastAuth.run_agent_id,
                    );
                    if (!identity) throw new Error("Missing transport binding");
                    return { instanceSecrets: identity.instanceSecrets, configuration: fastAuth.plugin_config_json ?? {} };
                  } catch (err) {
                    throw new PluginTaskHostError("transport_unavailable", "Plugin task transport unavailable", {
                      cause: err,
                    });
                  }
                },
              )
            : undefined;
          const fastParams = {
            driverKey: fastDriverKey,
            companyId: input.companyId,
            environmentId: fastAuth.environment_id,
            issueId: fastAuth.issue_id,
            config: fastDriverConfig,
            taskId: fastAuth.task_id,
            runId: fastAuth.run_id,
            agentId: fastAuth.run_agent_id,
            projectIds: [...operation.projectIds],
            lease: { providerLeaseId: fastAuth.task_id, metadata: fastMeta },
            ...(fastWorkspaceBinding ? { workspace: fastWorkspaceBinding } : {}),
            operation,
            executionContextSupported: 1 as const,
            ...(fastExecutionContext ? { executionContext: fastExecutionContext } : {}),
          };
          const closeWindow = openPluginStartupWindow(fastAuth.plugin_id, fastAuth.task_id, fastAuth.run_id);
          let rawFastAuthResult: unknown;
          try {
            if (!context) {
              rawFastAuthResult = await workers
                .call(fastAuth.plugin_id, "environmentTask", fastParams, 60_000)
                .catch((err) => {
                  if (hasClassifiedPluginTaskFailure(err)) throw err;
                  throw new PluginTaskHostError("transport_unavailable", "Plugin worker call failed", { cause: err });
                });
            } else {
              const fastAuthCeilingMs = fastExecutionContext
                ? Math.max(1, context.stageDeadlineAtMs - Date.now())
                : 60_000;
              rawFastAuthResult = await callWorkerWithinExecutionContext(
                context,
                fastAuthCeilingMs,
                (rpcTimeoutMs, settled) =>
                  workers
                    .call(fastAuth.plugin_id, "environmentTask", fastParams, rpcTimeoutMs, undefined, settled, context.id)
                    .catch((err) => {
                      if (hasClassifiedPluginTaskFailure(err)) throw err;
                      throw new PluginTaskHostError("transport_unavailable", "Plugin worker call failed", { cause: err });
                    }),
              );
            }
          } finally {
            closeWindow();
          }
          if (fastExecutionContext) context!.assertOpen();
          const parsedAuth = parseEnvironmentTaskResult(operation, fastAuth.task_id, rawFastAuthResult);
          if (parsedAuth.kind === "project_auth") {
            if (parsedAuth.configurationId !== operation.configurationId || parsedAuth.provider !== operation.provider) {
              throw new Error("Plugin Runner project validation identity mismatch");
            }
            if (parsedAuth.allowed) {
              if (context instanceof NativeExecutionContext && failedWarmPrepareContexts.has(context)) {
                throw new Error("Plugin Runner preparation failed before project validation");
              }
              const preparedIdentity =
                (usedWarmPrepareClearedAuth || context === undefined) &&
                fastMeta.runnerTaskIdentity &&
                typeof fastMeta.runnerTaskIdentity === "object" &&
                !Array.isArray(fastMeta.runnerTaskIdentity) &&
                (fastMeta.runnerTaskIdentity as Record<string, unknown>).runId === fastAuth.run_id
                  ? (fastMeta.runnerTaskIdentity as Record<string, unknown>)
                  : null;
              const saved = await db
                .update(environmentLeases)
                .set({
                  metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
                    runnerTaskProjectAuthValidation: {
                      configurationId: parsedAuth.configurationId,
                      provider: parsedAuth.provider,
                      projectIds: [...operation.projectIds],
                    },
                    ...(preparedIdentity
                      ? {
                          runnerTaskDispatched: true,
                          runnerTaskExecutionStopped: false,
                          runnerTaskSessionRetained: false,
                          runnerTaskIdentity: preparedIdentity,
                        }
                      : {}),
                  })}::jsonb`,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(environmentLeases.id, fastAuth.lease_id),
                    eq(environmentLeases.companyId, input.companyId),
                    eq(environmentLeases.status, "active"),
                    isNull(environmentLeases.releasedAt),
                    eq(environmentLeases.heartbeatRunId, fastAuth.run_id),
                    eq(environmentLeases.providerLeaseId, fastAuth.task_id),
                    sql`(${environmentLeases.provider} like 'plugin:%' or ${environmentLeases.metadata}->>'driver' = 'plugin') and coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') <> 'true'`,
                  ),
                )
                .returning({ id: environmentLeases.id });
              if (saved.length !== 1) throw new Error("Plugin Runner project validation lease expired");
              if (preparedIdentity) {
                noteWarmPreparedLeaseIdentitySynced(
                  db,
                  { companyId: input.companyId, leaseId: fastAuth.lease_id, runId: fastAuth.run_id, taskId: fastAuth.task_id },
                  preparedIdentity,
                  context instanceof NativeExecutionContext
                    ? {
                        signal: context.signal,
                        isActive: () => context.active,
                      }
                    : undefined,
                );
              }
            } else {
              clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId, leaseId: fastAuth.lease_id });
            }
          }
          return parsedAuth;
        } catch (error) {
          clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId, leaseId: fastAuth.lease_id });
          defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, fastAuth.task_id);
          throw buildPluginTaskOperationError(operation.kind, error);
        }
      }
    }
  }
  const [row] = await db.select({ lease: environmentLeases, environment: environments, run: heartbeatRuns })
    .from(environmentLeases)
    .leftJoin(environments, eq(environments.id, environmentLeases.environmentId))
    .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId), eq(heartbeatRuns.companyId, environmentLeases.companyId)))
    .where(and(eq(environmentLeases.id, input.leaseId), eq(environmentLeases.companyId, input.companyId))).limit(1);
  if (!row || !row.lease.providerLeaseId) throw new Error("Plugin-provided Runner execution lease unavailable");
  const { lease, environment, run } = row;
  const context = input.executionContext;
  if (context !== undefined) {
    if (!(context instanceof NativeExecutionContext) || !run) {
      throw new Error("native_execution_context_unavailable");
    }
    try {
      context.assertScope({ companyId: input.companyId, agentId: run.agentId, runId: run.id });
    } catch (error) {
      if (hasClassifiedPluginTaskFailure(error)) {
        throw buildPluginTaskOperationError(operation.kind, error);
      }
      throw error;
    }
  }
  const taskId = row.lease.providerLeaseId;
  if (input.expectedTaskId !== undefined && input.expectedTaskId !== taskId) throw new Error("Plugin Runner physical task changed");
  const metadata = lease.metadata ?? {};
  const ownership = operation.kind === "ensure_ownership";
  if (operation.kind === "describe" && metadata.portableTaskOwnershipReady !== true && metadata.portableTaskSuccessor === undefined &&
      (metadata.portableTaskPredecessor !== undefined || typeof metadata.portableTaskPreviousLeaseId === "string")) {
    await reconcilePluginTaskAdmission(db, lease, request =>
      executeEnvironmentTask(db, workers, { ...input, operation: request }), context?.signal ?? input.ownershipSignal);
    return executeEnvironmentTask(db, workers, input);
  }
  const requiresOwnership = !["ensure_ownership", "status", "stop", "complete"].includes(operation.kind);
  const stoppedCredentialHandoff = operation.kind === "credentials" && input.expectedTaskId === taskId &&
    canReadStoppedPluginTaskCredential(metadata, operation.accountIdentity);
  if (requiresOwnership && (metadata.portableTaskSuccessor !== undefined && !stoppedCredentialHandoff ||
      (metadata.portableTaskPredecessor !== undefined || metadata.portableTaskPreviousLeaseId !== undefined) && metadata.portableTaskOwnershipReady !== true)) {
    throw new Error("Plugin Runner session ownership unavailable");
  }
  if (ownership) {
    if (!environment || lease.status !== "active" || lease.releasedAt || run?.status !== "running" ||
        metadata.runnerTaskRetiring === true || lease.expiresAt && lease.expiresAt.getTime() <= Date.now()) {
      throw new Error("Plugin-provided Runner execution lease is not active");
    }
    assertPluginTaskOwnershipDispatch(lease, operation);
  }
  const probe = metadata.runnerTaskProbe as { runId?: unknown; sessionId?: unknown; expiresAtMs?: unknown } | undefined;
  const activeProbe = lease.heartbeatRunId === null && lease.issueId === null && probe
    && typeof probe.runId === "string" && typeof probe.sessionId === "string"
    && typeof probe.expiresAtMs === "number" && probe.expiresAtMs > Date.now();
  // write_file shares read_file's authority: the submitted Runner identity of the running task.
  const fileOperation = operation.kind === "read_file" || operation.kind === "write_file";
  const externalState = operation.kind === "read_external_provider_state";
  const checkpointIdentity = operation.kind === "read_state" || externalState || fileOperation ? operation.identity
    : operation.kind === "archive_state" ? operation.priorIdentity : null;
  const runner = checkpointIdentity ? { runnerId: checkpointIdentity.runnerInstanceId, leaseId: checkpointIdentity.environmentLeaseId,
    runId: checkpointIdentity.runId, sessionId: checkpointIdentity.normalizedSessionId } : operation.kind === "submit" ? operation.runner : operation.kind === "prepare" ? {
    runnerId: operation.requirements.identity.runnerInstanceId,
    leaseId: operation.requirements.identity.environmentLeaseId,
    runId: operation.requirements.identity.runId, sessionId: operation.requirements.identity.normalizedSessionId,
  } : null;
  const launches = operation.kind === "submit" || operation.kind === "prepare";
  const scopesProjects = launches || operation.kind === "check_project_auth" || fileOperation;
  const retainedTask = operation.kind === "release" || operation.kind === "resume";
  const resumeFrom = launches || checkpointIdentity ? (operation as { resumeFrom?: string }).resumeFrom : undefined;
  const savedIdentity = metadata.runnerTaskIdentity as Record<string, unknown> | undefined;
  const prior = operation.kind === "prepare" ? operation.priorIdentity : undefined;
  const priorSaved = metadata.runnerTaskPriorIdentity as Record<string, unknown> | undefined;
  const firstPortableResume = operation.kind === "resume" && !savedIdentity &&
    metadata.portableTaskPredecessor !== undefined;
  if (firstPortableResume && (run?.status !== "running" ||
      !await readyPortableTaskSource(db, input.companyId, lease.id, operation.identity))) {
    throw new Error("Plugin Runner session ownership unavailable");
  }
  const matches = (identity: typeof prior, saved: Record<string, unknown> | undefined) => !!identity && !!saved &&
    identity.runnerInstanceId === saved.runnerId && identity.environmentLeaseId === saved.leaseId &&
    identity.normalizedSessionId === saved.sessionId && identity.runId === saved.runId &&
    identity.turnId === saved.turnId && identity.itemId === saved.itemId;
  const portableCheckpoint = operation.kind === "read_state" && !resumeFrom && !savedIdentity &&
    metadata.portableTaskPredecessor !== undefined
    ? (await readyPortableTaskSource(db, input.companyId, lease.id, operation.identity))?.taskId : undefined;
  const matchesReusedLeaseCheckpoint = async (): Promise<boolean> => {
    if (
      operation.kind !== "read_state" ||
      resumeFrom ||
      !checkpointIdentity ||
      lease.leasePolicy !== "reuse_by_environment" ||
      metadata.runnerTaskReused !== true
    ) {
      return false;
    }
    if (
      lease.status === "active" &&
      !lease.releasedAt &&
      run?.status === "running" &&
      savedIdentity &&
      typeof savedIdentity.runId === "string" &&
      savedIdentity.runId !== run.id &&
      checkpointIdentity.runId === run.id &&
      checkpointIdentity.normalizedSessionId === savedIdentity.sessionId &&
      (checkpointIdentity.environmentLeaseId === lease.id ||
        checkpointIdentity.environmentLeaseId === savedIdentity.leaseId)
    ) {
      return true;
    }
    const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
    const uuidRegex = new RegExp(uuidPattern, "i");
    const prevId = typeof metadata.runnerTaskPreviousLeaseId === "string"
      ? metadata.runnerTaskPreviousLeaseId
      : null;
    if (!prevId || prevId === lease.id || !uuidRegex.test(prevId) || !uuidRegex.test(lease.id)) {
      return false;
    }
    const leaseAgentId = typeof metadata.agentId === "string" ? metadata.agentId : null;
    const rawRows = await db.execute(sql`
      WITH RECURSIVE chain(id, previous_id, depth, visited, metadata) AS (
        SELECT
          el.id,
          CASE
            WHEN (el.metadata->>'runnerTaskPreviousLeaseId') ~* ${uuidPattern}
              THEN (el.metadata->>'runnerTaskPreviousLeaseId')::uuid
            ELSE NULL
          END,
          1,
          ARRAY[${lease.id}::uuid, el.id],
          el.metadata
        FROM environment_leases el
        WHERE el.id = ${prevId}::uuid
          AND el.id <> ${lease.id}::uuid
          AND el.company_id = ${input.companyId}::uuid
          AND el.provider IS NOT DISTINCT FROM ${lease.provider ?? null}::text
          AND el.provider_lease_id IS NOT DISTINCT FROM ${lease.providerLeaseId ?? null}::text
          AND el.environment_id IS NOT DISTINCT FROM ${lease.environmentId ?? null}::uuid
          AND el.lease_policy = 'reuse_by_environment'
          AND el.issue_id IS NOT DISTINCT FROM ${lease.issueId ?? null}::uuid
          AND el.execution_workspace_id IS NOT DISTINCT FROM ${lease.executionWorkspaceId ?? null}::uuid
          AND (el.metadata->>'agentId') IS NOT DISTINCT FROM ${leaseAgentId}::text
        UNION ALL
        SELECT
          parent.id,
          CASE
            WHEN (parent.metadata->>'runnerTaskPreviousLeaseId') ~* ${uuidPattern}
              THEN (parent.metadata->>'runnerTaskPreviousLeaseId')::uuid
            ELSE NULL
          END,
          chain.depth + 1,
          chain.visited || parent.id,
          parent.metadata
        FROM chain
        JOIN environment_leases parent
          ON parent.id = chain.previous_id
         AND parent.company_id = ${input.companyId}::uuid
         AND parent.provider IS NOT DISTINCT FROM ${lease.provider ?? null}::text
         AND parent.provider_lease_id IS NOT DISTINCT FROM ${lease.providerLeaseId ?? null}::text
         AND parent.environment_id IS NOT DISTINCT FROM ${lease.environmentId ?? null}::uuid
         AND parent.lease_policy = 'reuse_by_environment'
         AND parent.issue_id IS NOT DISTINCT FROM ${lease.issueId ?? null}::uuid
         AND parent.execution_workspace_id IS NOT DISTINCT FROM ${lease.executionWorkspaceId ?? null}::uuid
         AND (parent.metadata->>'agentId') IS NOT DISTINCT FROM ${leaseAgentId}::text
        WHERE chain.depth < 32
          AND chain.previous_id IS NOT NULL
          AND NOT (chain.previous_id = ANY(chain.visited))
      )
      SELECT id, metadata FROM chain
    `);
    const chainRows = (Array.isArray(rawRows)
      ? rawRows
      : (rawRows as { rows?: unknown[] } | null)?.rows ?? []) as Array<{ metadata?: unknown }>;
    for (const prev of chainRows) {
      const prevMeta = (prev.metadata && typeof prev.metadata === "object" ? prev.metadata : {}) as Record<string, unknown>;
      const prevSavedIdentity = prevMeta.runnerTaskIdentity as Record<string, unknown> | undefined;
      const prevPriorSaved = prevMeta.runnerTaskPriorIdentity as Record<string, unknown> | undefined;
      if (matches(checkpointIdentity, prevSavedIdentity) || matches(checkpointIdentity, prevPriorSaved)) {
        return true;
      }
    }
    return false;
  };
  const ownCheckpoint = checkpointIdentity && !resumeFrom &&
    (portableCheckpoint || matches(checkpointIdentity,savedIdentity) || !fileOperation && matches(checkpointIdentity,priorSaved) || await matchesReusedLeaseCheckpoint());
  if (checkpointIdentity && !resumeFrom && !ownCheckpoint) throw new Error("Plugin Runner state identity mismatch");
  if (externalState && (!matches(checkpointIdentity ?? undefined, savedIdentity) || activeProbe ||
    checkpointIdentity?.runId !== run?.id || checkpointIdentity?.environmentLeaseId !== lease.id ||
    metadata.runnerTaskDispatched !== true || metadata.runnerTaskExecutionStopped === true)) {
    throw new Error("Plugin external Runner state identity mismatch");
  }
  const retainedCheckpointRead = operation.kind === "read_state" && ownCheckpoint &&
    lease.leasePolicy === "reuse_by_environment" && ["retained", "expired"].includes(lease.status) &&
    run?.status === "succeeded" && metadata.runnerTaskDispatched === true &&
    (metadata.runnerTaskLifecyclePolicy as {mode?:unknown}|undefined)?.mode === "warm";
  const retainedConnection = operation.kind === "connection" && environment !== null &&
    lease.leasePolicy === "reuse_by_environment" && lease.status === "retained" &&
    run?.status === "succeeded" && savedIdentity?.runId === run.id &&
    metadata.runnerTaskDispatched === true && metadata.runnerTaskExecutionStopped !== true &&
    metadata.runnerTaskRetiring !== true && (!lease.expiresAt || lease.expiresAt.getTime() > Date.now()) &&
    (metadata.runnerTaskLifecyclePolicy as { mode?: unknown } | undefined)?.mode === "warm";
  if ((externalState || fileOperation || operation.kind === "describe" || operation.kind === "prepare" || operation.kind === "submit" || (operation.kind === "connection" && !retainedConnection) || (operation.kind === "read_state" && metadata.runnerTaskExecutionStopped !== true && !retainedCheckpointRead) || operation.kind === "archive_state" || operation.kind === "check_project_auth" || operation.kind === "copilot_metadata") &&
      (metadata.runnerTaskRetiring === true || !environment || (!activeProbe && run?.status !== "running") || lease.status !== "active" || (lease.expiresAt && lease.expiresAt.getTime() <= Date.now()))) throw new Error("Plugin-provided Runner execution lease is not active");
  if (operation.kind === "copilot_metadata" && !activeProbe) throw new Error("Copilot metadata requires a private setup lease");
  const portableAttachment = prior && metadata.runnerTaskReused !== true &&
    metadata.portableTaskPredecessor !== undefined
    ? (await readyPortableTaskSource(db, input.companyId, lease.id, prior))?.taskId : undefined;
  const warmAttachment = !!prior && (metadata.runnerTaskReused === true || !!portableAttachment) &&
    (portableAttachment && !savedIdentity || matches(prior, savedIdentity) ||
      matches(prior, priorSaved) && operation.kind === "prepare" && matches(operation.requirements.identity, savedIdentity)) &&
    runner?.runnerId === prior.runnerInstanceId &&
    runner?.leaseId === prior.environmentLeaseId && runner?.sessionId === prior.normalizedSessionId;
  if (prior && !warmAttachment) throw new Error("Plugin warm task prior identity mismatch");
  const portableAuthority = firstPortableResume || portableAttachment
    ? sql`${environmentLeases.metadata}->'portableTaskSuccessor' is null
        and ${environmentLeases.metadata}->'portableTaskOwnershipReady' = 'true'::jsonb
        and coalesce(${environmentLeases.metadata}->>'portableTaskCheckpointUnavailable', 'false') != 'true'
        and ${environmentLeases.metadata}->'portableTaskPredecessor' = ${JSON.stringify(metadata.portableTaskPredecessor)}::jsonb`
    : undefined;
  if (runner && ((!checkpointIdentity || !resumeFrom) && !(ownCheckpoint && !fileOperation) && runner.runId !== (activeProbe ? probe.runId : run?.id) || (!resumeFrom && runner.leaseId !== lease.id && !ownCheckpoint && !warmAttachment)
    || (activeProbe && (runner.sessionId !== probe.sessionId || (launches && operation.projectIds.length > 0))))) {
    throw new Error("Plugin-provided Runner execution identity mismatch");
  }
  let stoppedSourceCheckpoint = false;
  // A retained predecessor session is read without a prior status round trip. Kept so a refused read can still
  // ask the provider whether that session is gone (see the catch below).
  let retainedSourceCheckpointLeaseId: string | undefined;
  if (runner && resumeFrom) {
    const inspectCheckpoint = operation.kind === "read_state";
    const candidates = await db.select({ id: environmentLeases.id, runId: environmentLeases.heartbeatRunId, metadata: environmentLeases.metadata }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.provider, lease.provider!),
      eq(environmentLeases.providerLeaseId, resumeFrom),
      inspectCheckpoint ? undefined : sql`${environmentLeases.metadata}->>'runnerTaskSessionRetained' = 'true'`,
      checkpointIdentity ? eq(environmentLeases.heartbeatRunId, checkpointIdentity.runId) : undefined,
    ));
    let sources = candidates;
    if (!checkpointIdentity && candidates.length > 1) {
      // Narrow reusable-lease replacements on one physical task without changing single-row
      // refusal semantics: drop leases whose own run never owned runnerTaskIdentity, then pick
      // the latest retained owner along a verified predecessor/successor chain.
      const owned = candidates.filter(row => {
        const meta = row.metadata as Record<string, unknown> | null;
        const identity = meta?.runnerTaskIdentity as Record<string, unknown> | undefined;
        return row.id !== lease.id && meta?.portableTaskSuccessor === undefined &&
          identity?.runnerId === runner.runnerId && identity?.leaseId === runner.leaseId &&
          identity?.sessionId === runner.sessionId && typeof row.runId === "string" &&
          identity?.runId === row.runId;
      });
      if (owned.length === 1) {
        sources = owned;
      } else if (owned.length > 1) {
        sources = (await resolveReusableLeaseChainLatest(db, {
          companyId: input.companyId, provider: lease.provider!, resumeFrom,
        }, owned)) ?? owned;
      }
    }
    const priorRunId = sources.length === 1 ? sources[0]!.runId : null;
    const sourceIdentity = sources.length === 1 ? sources[0]!.metadata?.runnerTaskIdentity as Record<string, unknown> | undefined : undefined;
    if (activeProbe || !priorRunId || (checkpointIdentity && (checkpointIdentity.runId !== priorRunId
      || checkpointIdentity.turnId !== sourceIdentity?.turnId || checkpointIdentity.itemId !== sourceIdentity?.itemId)) || resumeFrom !== await resolvePluginTaskResume(db, {
      companyId: input.companyId, leaseId: lease.id,
      priorIdentity: { runnerInstanceId: runner.runnerId, environmentLeaseId: runner.leaseId,
        runId: priorRunId, normalizedSessionId: runner.sessionId },
      inspectCheckpoint,
    })) throw new Error("Plugin Runner resume identity mismatch");
    // Older providers misclassified suspended checkpoints. A fresh provider
    // attestation may repair availability, but never supplies stop/owner authority.
    if (inspectCheckpoint && sources[0]!.metadata?.runnerTaskSessionRetained !== true) {
      const status = await executeEnvironmentTask(db, workers, { companyId: input.companyId,
        leaseId: sources[0]!.id, operation: { kind: "status" } });
      if (status.kind !== "status" || status.executionStopped !== true || status.sessionStateAvailable !== true) {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: status.kind === "status" && status.executionStopped === true,
          ...(status.kind === "status" && typeof status.sessionStateAvailable === "boolean"
            ? { sessionStateAvailable: status.sessionStateAvailable }
            : {}),
          ...(status.kind === "status" ? { phase: status.phase } : {}),
        });
      }
      if (resumeFrom !== await resolvePluginTaskResume(db, { companyId: input.companyId, leaseId: lease.id,
        priorIdentity: { runnerInstanceId: runner.runnerId, environmentLeaseId: runner.leaseId,
          runId: priorRunId, normalizedSessionId: runner.sessionId } })) {
        throw pluginTaskResumeRefused("resume_task_mismatch");
      }
    } else if (inspectCheckpoint) {
      retainedSourceCheckpointLeaseId = sources[0]!.id;
    }
    stoppedSourceCheckpoint = true;
  }
  if (metadata.driver !== "plugin" || typeof metadata.pluginId !== "string" || typeof metadata.driverKey !== "string") {
    throw new Error("Plugin-provided Runner execution lease has no pinned plugin driver");
  }
  const workspaceBinding = readWorkspaceProviderBinding(lease.metadata);
  const savedProjectIds = metadata.runnerTaskProjectIds ?? [];
  const validSavedProjectIds = Array.isArray(savedProjectIds) && savedProjectIds.every(id => typeof id === "string");
  const prefetchProjectIds: string[] = scopesProjects ? operation.projectIds : (retainedTask && validSavedProjectIds ? [...savedProjectIds as string[]] : []);
  // Bind the declaration lookup and both preparation calls to one process.
  const preparingProcess = operation.kind === "prepare" ? workers.getWorker(metadata.pluginId)?.processToken : null;
  const [plugin, issue, prefetchedWorkspaceRows, prefetchedAuthorizedProjects] = await Promise.all([
    pluginRegistryService(db).getById(metadata.pluginId),
    scopesProjects && lease.issueId
      ? db.select({ id: issues.id }).from(issues)
          .where(and(eq(issues.id, lease.issueId), eq(issues.companyId, input.companyId))).limit(1).then(rows => rows[0])
      : Promise.resolve(null),
    workspaceBinding
      ? db.select().from(executionWorkspaces).where(and(
          eq(executionWorkspaces.id, workspaceBinding.executionWorkspaceId), eq(executionWorkspaces.companyId, input.companyId)))
      : Promise.resolve(undefined),
    prefetchProjectIds.length > 0 && !activeProbe
      ? db.select({ id: projects.id }).from(projects)
          .where(and(eq(projects.companyId, input.companyId), inArray(projects.id, prefetchProjectIds)))
      : Promise.resolve(null),
  ]);
  const driver = plugin?.manifestJson.environmentDrivers?.find(value => value.driverKey === metadata.driverKey);
  if (!plugin || plugin.status !== "ready" || !driver?.supportsTasks ||
      !plugin.manifestJson.capabilities.includes("environment.drivers.register")) {
    throw new Error("Plugin-provided Runner execution provider unavailable");
  }
  const worker = workers.getWorker(plugin.id);
  if (ownership && !worker && driver.sessionHandoffVersion === 1) throw new PluginTaskOwnershipPendingError();
  if (!worker) {
    throw Object.assign(
      buildPluginTaskOperationError(
        operation.kind,
        new PluginTaskHostError("worker_unavailable", "Plugin-provided Runner execution provider unavailable"),
      ),
      { message: "Plugin-provided Runner execution provider unavailable" },
    );
  }
  if (!worker.supportedMethods.includes("environmentTask")) {
    throw new Error("Plugin-provided Runner execution provider unavailable");
  }
  if (operation.kind === "resume" && operation.handoffCredential && driver.sessionHandoffVersion !== 1) {
    throw new Error("Plugin Runner credential handoff unavailable");
  }
  if (ownership && driver.sessionHandoffVersion !== 1) throw new Error("Plugin Runner ownership reconciliation unavailable");
  // While a task operation for a run is in flight, its plugin may report the
  // run's startup stage for display (run-startup-stage).
  const callWorker = async <M extends HostToWorkerMethodName>(method: M, params: HostToWorkerMethods[M][0], timeout?: number): Promise<HostToWorkerMethods[M][1]> => {
    const closeStartupWindow = method === "environmentTask" && run ? openPluginStartupWindow(plugin.id, taskId, run.id) : null;
    try { return await callPluginWorker(method, params, timeout); } finally { closeStartupWindow?.(); }
  };
  const wrapWorkerCall = async <T>(call: Promise<T>): Promise<T> => {
    try {
      return await call;
    } catch (error) {
      if (hasClassifiedPluginTaskFailure(error)) throw error;
      throw new PluginTaskHostError("transport_unavailable", "Plugin worker call failed", { cause: error });
    }
  };
  const callPluginWorker = async <M extends HostToWorkerMethodName>(method: M, params: HostToWorkerMethods[M][0], timeout?: number): Promise<HostToWorkerMethods[M][1]> => {
    if (!context) {
      const cleanup = metadata.runnerTaskStartupCleanup as { contextId?: unknown; requiresPreparationStop?: unknown } | undefined;
      if (["stop", "status", "complete", "credentials"].includes(operation.kind) && typeof cleanup?.contextId === "string" && typeof cleanup.requiresPreparationStop === "boolean") {
        return wrapWorkerCall(workers.call(plugin.id, method, params, timeout, undefined, undefined, cleanup.contextId));
      }
      return wrapWorkerCall(timeout === undefined ? workers.call(plugin.id, method, params) : workers.call(plugin.id, method, params, timeout));
    }
    return await callWorkerWithinExecutionContext(context, timeout, (rpcTimeoutMs, settled) =>
      wrapWorkerCall(
        workers.call(plugin.id, method, params, rpcTimeoutMs, undefined, settled, context.id),
      ),
    );
  };
  if (scopesProjects && lease.issueId && !issue) throw new Error("Plugin-provided Runner execution issue unavailable");
  if (metadata.workspaceProvider !== undefined && !workspaceBinding) throw new Error("Invalid managed workspace binding");
  if (workspaceBinding) {
    const [workspace] = prefetchedWorkspaceRows ?? [];
    const saved = readWorkspaceProviderBinding(workspace?.metadata);
    if (!workspace || workspace.id !== lease.executionWorkspaceId || workspace.providerType !== "plugin" || workspace.providerRef !== workspaceBinding.workspaceRef ||
        (scopesProjects && !["active", "idle", "in_review"].includes(workspace.status)) ||
        workspaceBinding.pluginId !== plugin.id || !saved || JSON.stringify(saved) !== JSON.stringify(workspaceBinding)) {
      throw new Error("Managed workspace execution binding changed");
    }
  }
  let freshWorkspace = metadata.freshWorkspace === undefined ? undefined : freshWorkspaceSchema.parse(metadata.freshWorkspace);
  if (freshWorkspace && driver.freshWorkspaceVersion !== 1 && (launches || operation.kind === "describe" || operation.kind === "check_project_auth"))
    throw new Error("Plugin-provided fresh workspace preparation unavailable");
  if (freshWorkspace && operation.kind === "prepare") {
    if (!lease.issueId) throw new Error("Fresh workspace task ownership is missing");
    freshWorkspace = await stageProviderFreshWorkspace({ db, companyId: input.companyId,
      issueId: lease.issueId, ...freshWorkspace, existing: freshWorkspace });
  }
  if (retainedTask && !validSavedProjectIds)
    throw new Error("Plugin Runner project scope changed");
  const projectIds: string[] = scopesProjects ? operation.projectIds : retainedTask ? [...savedProjectIds as string[]] : [];
  if (scopesProjects && Array.isArray(metadata.runnerTaskProjectIds) &&
      JSON.stringify(projectIds) !== JSON.stringify(metadata.runnerTaskProjectIds)) throw new Error("Plugin Runner project scope changed");
  if (activeProbe && projectIds.length > 0) throw new Error("Plugin Runner probe cannot use project mounts");
  if (projectIds.length > 0) {
    const authorizedProjects = prefetchedAuthorizedProjects ?? [];
    if (authorizedProjects.length !== projectIds.length) throw new Error("Plugin-provided Runner execution project unavailable");
  }
  // Provider identity comes from the lease. Editing the environment must never
  // redirect status or cleanup to a replacement plugin.
  const config = (environment?.config ?? {}) as Record<string, unknown>;
  const driverConfig = config.pluginKey === plugin.pluginKey && config.driverKey === metadata.driverKey
    ? (config.driverConfig as Record<string, unknown> | undefined) ?? {} : {};
  let requiredProjectAuthProof: Record<string, unknown> | undefined;
  if (fileOperation) {
    const proof = metadata.runnerTaskProjectAuthValidation as { projectIds?: string[] } | undefined;
    if (metadata.runnerTaskExecutionStopped === true || !Array.isArray(proof?.projectIds) ||
      JSON.stringify([...proof.projectIds].sort()) !== JSON.stringify([...operation.projectIds].sort()))
      throw new Error("Plugin Runner file scope unavailable");
  }
  const gatedHarness = operation.kind === "submit" ? operation.runner.harness
    : operation.kind === "resume" ? [metadata.runnerTaskHarness, savedIdentity?.harness].find(value => typeof value === "string") as string | undefined
    : undefined;
  if (gatedHarness && driver.supportedAdapters) {
    const adapter = agentHarnessName("paperclip_runner", ["codex", "opencode", "openai_dot", "grok_bot", "claude_duet", "muse"].includes(gatedHarness)
      ? { provider: gatedHarness } : { provider: "acpx", acpxAgent: gatedHarness });
    if (!pluginDriverSupportedAdapters(driver, worker.supportedMethods)?.includes(adapter)) {
      throw new Error("Plugin Runner harness is unavailable on this environment");
    }
  }
  if (operation.kind === "submit") {
    const proof = metadata.runnerTaskProjectAuthValidation as { configurationId?: unknown; provider?: unknown; projectIds?: string[] } | undefined;
    const projectAuthProvider = (harness: string) => harness === "codex" ? "openai" : harness === "claude" ? "anthropic" : harness;
    const provider = projectAuthProvider(operation.runner.harness);
    if (!provider || !operation.preparedLaunchId || proof?.configurationId !== operation.preparedLaunchId || proof.provider !== provider
      || (!Array.isArray(proof.projectIds) ? null : JSON.stringify([...proof.projectIds].sort())) !== JSON.stringify([...operation.projectIds].sort())
      || (operation.credential && projectAuthProvider(operation.credential.type === "claude-env" ? "claude" : operation.credential.provider) !== provider)) {
      throw new Error("Plugin Runner managed project authentication validation unavailable");
    }
    requiredProjectAuthProof = proof as Record<string, unknown>;
  }
  if (operation.kind === "check_project_auth" || (operation.kind === "prepare" && !warmAttachment)) {
    await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskProjectAuthValidation'` })
      .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId)));
  }
  if (operation.kind === "submit" && activeProbe) {
    const remainingMs = Number(probe.expiresAtMs) - Date.now();
    if (remainingMs <= 0 || !operation.launch) throw new Error("Plugin-provided Runner probe lease is not active");
    // Runner itself must stop if Core disappears during a setup probe.
    const requestedLimits = [operation.launch.maxRuntimeMs, operation.launch.maxLifetimeMs]
      .filter((value): value is number => typeof value === "number" && value > 0);
    operation.launch.maxRuntimeMs = Math.min(remainingMs, ...requestedLimits);
    delete operation.launch.maxLifetimeMs;
  }
  if (operation.kind === "submit" || operation.kind === "copilot_metadata" || firstPortableResume) {
    // No ticket, headers, environment values, or launch paths belong in metadata.
    // New execution invalidates this lease's earlier stop receipt with its stop flag.
    const dispatched = {
      runnerTaskLease: true, runnerTaskDispatched: true,
      runnerTaskExecutionStopped: false, runnerTaskSessionRetained: false,
      ...(operation.kind === "submit" ? {
        runnerTaskIdentity: operation.runner,
        runnerTaskHarness: operation.runner.harness,
        runnerTaskResumeFrom: operation.resumeFrom ?? null,
        runnerTaskAccountIdentity: operation.accountIdentity,
      } : {}),
    };
    const marked = await db.update(environmentLeases).set({
      metadata: sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskAdmissionRejection' - 'remoteExecutionTermination' - 'runnerTaskCompletedTaskId') || ${JSON.stringify(dispatched)}::jsonb`,
    }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.status, "active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`,
      requiredProjectAuthProof ? sql`${environmentLeases.metadata}->'runnerTaskProjectAuthValidation' = ${JSON.stringify(requiredProjectAuthProof)}::jsonb` : undefined,
      firstPortableResume ? portableAuthority : undefined,
    )).returning({ id: environmentLeases.id });
    if (marked.length !== 1) throw new Error("Plugin-provided Runner execution lease is not active");
  }
  if (warmAttachment && operation.kind === "prepare") {
    const i = operation.requirements.identity;
    const startup = context?.pluginSupported ? { contextId: context.id, deadlineAtMs: context.deadlineAtMs, runId: i.runId } : undefined;
    const marked = await db.update(environmentLeases).set({ metadata: sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskProjectAuthValidation' - 'runnerTaskCompletedTaskId') || ${JSON.stringify({
      runnerTaskPriorIdentity: { runnerId: prior!.runnerInstanceId, leaseId: prior!.environmentLeaseId, runId: prior!.runId,
        sessionId: prior!.normalizedSessionId, turnId: prior!.turnId, itemId: prior!.itemId },
      runnerTaskIdentity: { runnerId: i.runnerInstanceId, leaseId: i.environmentLeaseId, runId: i.runId,
        sessionId: i.normalizedSessionId, turnId: i.turnId, itemId: i.itemId },
      ...(startup ? { runnerTaskStartup: startup } : {}),
    })}::jsonb` }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, "active"),
      sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`,
      portableAttachment ? portableAuthority : undefined,
      savedIdentity ? sql`${environmentLeases.metadata}->'runnerTaskIdentity' = ${JSON.stringify(savedIdentity)}::jsonb`
        : sql`${environmentLeases.metadata}->'runnerTaskIdentity' is null`)).returning({id:environmentLeases.id});
    if (marked.length !== 1) throw new Error("Plugin warm task attachment lost authority");
  }
  async function recordTaskStop(result: Extract<ReturnType<typeof parseEnvironmentTaskResult>, {kind:"status" | "copilot_metadata"}>) {
    clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId, leaseId: lease.id });
    const receipt = result.kind === "status" && result.executionStopped === true
      ? remoteTerminationReceipt(lease, { providerLeaseId: taskId, state: "stopped" })
      : undefined;
    const availability = result.kind === "status" ? result.sessionStateAvailable : undefined;
    await db.update(environmentLeases).set({
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ runnerTaskExecutionStopped: true,
        ...(typeof availability !== "boolean" && input.keepRetainedSessionWhenUnknown ? {}
          : { runnerTaskSessionRetained: availability === true }),
        ...(result.kind === "status" && result.preparationStopped === true ? { runnerTaskPreparationStopped: true } : {}),
        ...(receipt ? { remoteExecutionTermination: receipt } : {}) })}::jsonb`,
    }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.providerLeaseId, taskId)));
  }
  try {
    const admissionRejection = metadata.runnerTaskAdmissionRejection as { taskId?: unknown } | undefined;
    const stoppedWithoutSession = !!run && metadata.runnerTaskExecutionStopped === true &&
      metadata.runnerTaskSessionRetained !== true && admissionRejection?.taskId !== taskId;
    const stoppedPredecessorSession = !!run && metadata.runnerTaskExecutionStopped === true &&
      typeof savedIdentity?.runId === "string" && savedIdentity.runId !== run.id &&
      admissionRejection?.taskId !== taskId;
    if (operation.kind === "describe" && (metadata.runnerTaskReused === true || stoppedWithoutSession || stoppedPredecessorSession)) {
      const alreadyStoppedAndCompleted =
        metadata.runnerTaskExecutionStopped === true &&
        metadata.runnerTaskDispatched === false &&
        metadata.runnerTaskCompletedTaskId === taskId &&
        (metadata.runnerTaskReused === true || stoppedPredecessorSession || metadata.runnerTaskSessionRetained !== true);
      const state = alreadyStoppedAndCompleted
        ? null
        : parseEnvironmentTaskResult({kind:"status"}, taskId, await callWorker("environmentTask", {
            driverKey: metadata.driverKey, companyId: input.companyId, environmentId: environment?.id ?? null,
            issueId: lease.issueId, config: driverConfig, taskId, runId: run?.id ?? null, agentId: run?.agentId ?? null,
            projectIds, lease: {providerLeaseId: taskId, metadata}, operation:{kind:"status"}, statusErrorCodeSupported: 1 as const,
          }));
      if (alreadyStoppedAndCompleted || (state?.kind === "status" && state.executionStopped === true &&
          (metadata.runnerTaskReused === true || stoppedPredecessorSession || state.sessionStateAvailable !== true))) {
        const sessionStateAvailable = alreadyStoppedAndCompleted
          ? metadata.runnerTaskSessionRetained === true
          : state!.kind === "status" && state!.sessionStateAvailable === true;
        if (!alreadyStoppedAndCompleted && state?.kind === "status") {
          await recordTaskStop(state);
          await executeEnvironmentTask(db, workers, {...input, expectedTaskId:taskId, operation:{kind:"complete"}});
        }
        // Preserve the predecessor's stop proof for checkpoint authorization.
        await propagatePredecessorPluginTaskRetention(db, {
          companyId: input.companyId,
          leaseId: lease.id,
          provider: lease.provider!,
          taskId,
          previousLeaseId: metadata.runnerTaskPreviousLeaseId,
          savedIdentity,
          sessionStateAvailable,
        });
        const replacementDriverKey = metadata.driverKey;
        const creationWorker = context && driver.creationOperationVersion === 1
          ? workers.getWorker(plugin.id) : undefined;
        const recoverableCreation = creationWorker?.supportedMethods.includes("environmentInspectLease") === true &&
          metadata.providerMetadata && typeof metadata.providerMetadata === "object" && !Array.isArray(metadata.providerMetadata);
        let abandoned = false;
        const fresh = await createOwnedSandbox(db, {
          companyId: input.companyId, environmentId: environment!.id, heartbeatRunId: lease.heartbeatRunId,
          issueId: lease.issueId, executionWorkspaceId: lease.executionWorkspaceId, provider: lease.provider!,
          pluginId: plugin.id, driverKey: replacementDriverKey, config: {}, requestKey: taskId,
          metadata: { driver: "plugin", pluginId: plugin.id, pluginKey: plugin.pluginKey, driverKey: replacementDriverKey,
            runnerTaskLease: true, agentId: run!.agentId,
            ...(context ? { runnerTaskCreationContextId: context.id } : {}),
            ...(recoverableCreation ? { creationOperationVersion: 1, providerMetadata: metadata.providerMetadata } : {}) },
        }, async identity => {
          const params = { driverKey: replacementDriverKey, companyId: input.companyId, environmentId: environment!.id,
            executionWorkspaceId: lease.executionWorkspaceId ?? undefined,
            issueId: lease.issueId, config: driverConfig, runId: identity.runId, creationOperationId: identity.id,
            agentId: run!.agentId, adapterType: "paperclip_runner",
            ...(typeof metadata.runnerTaskRequestedExpiresAt === "string" ? { requestedExpiresAt: metadata.runnerTaskRequestedExpiresAt } : {}) };
          if (!context) {
            return workers.call(plugin.id, "environmentAcquireLease", params, 30_000).catch(error => {
              if (hasClassifiedPluginTaskFailure(error)) throw error;
              throw new PluginTaskHostError("replacement_unavailable", "Plugin replacement task unavailable", { cause: error });
            });
          }
          const settled = context.trackWorker();
          let observedResource: Parameters<typeof queueSandboxCreationCleanup>[1] | undefined;
          let dispatched = false;
          let observeError: unknown;
          try {
            return await context.wait(() => {
              dispatched = true;
              const observe = async (result: HostToWorkerMethods["environmentAcquireLease"][1]) => {
                try {
                  if (!result.providerLeaseId || result.providerLeaseId === taskId) throw new Error("Plugin replacement task identity unavailable");
                  const resource = { id: identity.id, companyId: input.companyId, environmentId: environment!.id,
                    providerLeaseId: result.providerLeaseId, providerMetadata: result.metadata };
                  await recordSandboxCreationResource(db, resource);
                  observedResource = resource;
                  if (abandoned || !context.active || context.signal.aborted || Date.now() >= context.deadlineAtMs) {
                    await queueSandboxCreationCleanup(db, resource);
                  }
                } catch (err) {
                  observeError = err;
                  throw err;
                }
              };
              const acquire = recoverableCreation
                ? creationWorker!.call("environmentAcquireLease", params, 30_000, undefined, settled, context.id, observe)
                : workers.call(plugin.id, "environmentAcquireLease", params, 30_000, undefined, settled, context.id, observe);
              return acquire.catch(error => {
                if (observeError !== undefined) throw observeError;
                if (hasClassifiedPluginTaskFailure(error)) throw error;
                throw new PluginTaskHostError("replacement_unavailable", "Plugin replacement task unavailable", { cause: error });
              });
            });
          } catch (error) {
            if (!dispatched) settled();
            abandoned = true;
            if (observedResource) await queueSandboxCreationCleanup(db, observedResource);
            throw error;
          }
        });
        if (!fresh.providerLeaseId || fresh.providerLeaseId === taskId) throw new Error("Plugin replacement task identity unavailable");
        const {runnerTaskIdentity:_identity,runnerTaskPriorIdentity:_prior,runnerTaskCredentialHandoff:_handoff,
          runnerTaskResumeFrom:_resume,runnerTaskPreviousLeaseId:_previous,remoteExecutionTermination:_stopped,
          runnerTaskCompletedTaskId:_completed,...rest}=metadata;
        const cleanRest = withoutReusableLeaseHandoff(withoutPortableTaskHandoff(rest)) ?? {};
        const replacementMetadata={...cleanRest,providerMetadata:fresh.metadata ?? {},runnerTaskReused:false,runnerTaskDispatched:false,
          runnerTaskExecutionStopped:false,runnerTaskSessionRetained:false};
        try {
          context?.assertOpen();
          if (!context) await recordSandboxCreationResource(db, { id: String(fresh.metadata!.creationOperationId), companyId: input.companyId,
            environmentId: environment!.id, providerLeaseId: fresh.providerLeaseId });
          const expiresAt=fresh.expiresAt ? new Date(fresh.expiresAt) : null;
          const deadline=typeof metadata.runnerTaskRequestedExpiresAt === "string" ? Date.parse(metadata.runnerTaskRequestedExpiresAt) : null;
          if ((expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) ||
              (deadline !== null && (!Number.isFinite(deadline) || !expiresAt || expiresAt.getTime() > deadline)))
            throw new Error("Plugin replacement task expiry is not bounded");
          await attachSandboxCreation(db, String(fresh.metadata!.creationOperationId), { companyId: input.companyId, environmentId: environment!.id, heartbeatRunId: lease.heartbeatRunId }, async tx => {
            context?.assertOpen();
            const [updated] = await tx.update(environmentLeases).set({providerLeaseId:fresh.providerLeaseId,expiresAt,
            metadata:{...replacementMetadata,creationOperationId:fresh.metadata!.creationOperationId},
          }).where(and(eq(environmentLeases.id,lease.id),eq(environmentLeases.providerLeaseId,taskId),
            eq(environmentLeases.status,"active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`)).returning({id:environmentLeases.id});
            if (!updated) throw new Error("Plugin task replacement ownership changed");
            const attached = (await environmentService(tx).getLeaseById(updated.id))!;
            context?.assertOpen();
            return attached;
          });
        } catch (error) {
          if (context) await queueSandboxCreationCleanup(db, { id: String(fresh.metadata!.creationOperationId), companyId: input.companyId,
            environmentId: environment!.id, providerLeaseId: fresh.providerLeaseId, providerMetadata: fresh.metadata });
          throw error;
        }
        return executeEnvironmentTask(db, workers, input);
      }
    }
    if (operation.kind === "complete") {
      await settlePluginTaskCredentialHandoff(db, { companyId: input.companyId, leaseId: lease.id, expectedTaskId: taskId }, metadata, accountIdentity =>
        fetchPluginTaskCredentialSnapshot(db, workers, {
          companyId: input.companyId,
          leaseId: lease.id,
          expectedTaskId: taskId,
          accountIdentity,
          executionContext: input.executionContext,
          ownershipSignal: input.ownershipSignal,
        }));
    }
    if (operation.kind !== "describe") {
      defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, taskId);
    }
    const describeCacheAgentId =
      run?.agentId ?? (typeof metadata.agentId === "string" && metadata.agentId.length > 0 ? metadata.agentId : null);
    const describeCacheKey =
      operation.kind === "describe" &&
      !freshWorkspace &&
      metadata.portableTaskPredecessor === undefined &&
      metadata.portableTaskPreviousLeaseId === undefined &&
      metadata.portableTaskSuccessor === undefined &&
      describeCacheAgentId &&
      environment?.id
        ? {
            companyId: input.companyId,
            agentId: describeCacheAgentId,
            environmentId: environment.id,
            providerLeaseId: taskId,
            workerProcessToken: workers.getWorker(plugin.id)?.processToken ?? null,
          }
        : null;
    if (describeCacheKey) {
      const cachedDescribe = defaultPluginTaskDescribeCache.take(describeCacheKey);
      if (cachedDescribe) {
        return cachedDescribe;
      }
    }
    const executionContext = context?.pluginSupported && ["describe", "prepare", "check_project_auth", "connection"].includes(operation.kind) ? await context.projection({ pluginId: plugin.id,
      leaseId: lease.id, taskId, environmentId: environment!.id }, async () => {
      try {
        const [identity, configuration] = await Promise.all([
          pluginAgentRuntimeIdentity(db, plugin.id, input.companyId, run!.agentId),
          pluginRegistryService(db).getConfig(plugin.id, input.companyId),
        ]);
        if (!identity) throw new Error("Missing transport binding");
        return { instanceSecrets: identity.instanceSecrets, configuration: configuration?.configJson ?? {} };
      } catch (err) { throw new PluginTaskHostError("transport_unavailable", "Plugin task transport unavailable", { cause: err }); }
    }) : undefined;
    const params = {
      driverKey: metadata.driverKey, companyId: input.companyId, environmentId: environment?.id ?? null,
      issueId: lease.issueId, config: driverConfig,
      taskId, runId: run?.id ?? (activeProbe ? String(probe.runId) : null), agentId: run?.agentId ?? null, projectIds,
      lease: { providerLeaseId: lease.providerLeaseId, metadata: lease.metadata ?? undefined },
      ...(workspaceBinding ? { workspace: workspaceBinding } : {}),
      ...(freshWorkspace && (scopesProjects || retainedTask) ? { fresh: freshWorkspace } : {}), operation,
      executionContextSupported: 1 as const, statusErrorCodeSupported: 1 as const,
      ...(executionContext ? { executionContext } : {}),
    };
    const timeout = operation.kind === "copilot_metadata" ? Math.max(1, Math.min(40_000, Number(probe?.expiresAtMs) - Date.now()))
      : executionContext ? Math.max(1, context!.stageDeadlineAtMs - Date.now())
      : driver.sessionHandoffVersion === 1 && (ownership || operation.kind === "describe") ? 90_000
      : operation.kind === "prepare" || operation.kind === "check_project_auth" || operation.kind === "submit" ? 60_000
      : operation.kind === "stop" ? 30_000 : 15_000;
    const dispatch = async () => {
      if (operation.kind === "prepare" && operation.requirements.runtimeContext && run
          && (driver.runtimeSkillPackagesVersion || run.contextSnapshot?.deferredPluginSkills === true)) {
        const deadline = Date.now() + timeout;
        const { preparePluginAssets } = await import("./native-runtime/plugin-skill-delivery.js");
        return preparePluginAssets(db, { companyId: input.companyId, runId: run.id, agentId: run.agentId },
          taskId, operation, { version: driver.runtimeSkillPackagesVersion, deadline, cancellation: context?.signal },
          (request, remaining) => {
            context?.assertOpen();
            if (!preparingProcess || workers.getWorker(plugin.id)?.processToken !== preparingProcess)
              throw new PluginTaskHostError("worker_unavailable", "Plugin worker changed during task preparation");
            return callWorker("environmentTask", { ...params, operation: request }, remaining);
          });
      }
      return callWorker("environmentTask", params, timeout);
    };
    const result = await dispatch().catch(error => {
      defaultPluginTaskDescribeCache.invalidateByLease(input.companyId, taskId);
      // The plugin may have applied the saved claim before its reply was lost.
      // Keep the same operation ID; the RPC response below still needs validation.
      if (ownership && (!(error instanceof JsonRpcCallError) ||
          error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT || error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE)) throw new PluginTaskOwnershipPendingError();
      throw error;
    });
    if (executionContext) context!.assertOpen();
    const parsed = parseEnvironmentTaskResult(operation, taskId, result);
    if (operation.kind === "submit" && parsed.kind === "admission_rejected") {
      const recorded = await db.update(environmentLeases).set({
        metadata: sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskIdentity' - 'runnerTaskResumeFrom') || ${JSON.stringify({
          runnerTaskAdmissionRejection: {
            taskId,
            reason: parsed.reason,
            ...(operation.resumeFrom ? { resumeFrom: operation.resumeFrom } : {}),
          },
          runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: false,
        })}::jsonb`,
      }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.providerLeaseId, taskId),
        sql`${environmentLeases.metadata}->>'runnerTaskDispatched' = 'true'`,
        sql`${environmentLeases.metadata}->'runnerTaskIdentity' = ${JSON.stringify(operation.runner)}::jsonb`,
      )).returning({ id: environmentLeases.id });
      if (recorded.length !== 1) throw new Error("Plugin Runner admission receipt is stale");
      return parsed;
    }
    if (stoppedSourceCheckpoint && parsed.kind === "state" && isSettledReadyRunnerState(parsed.state)) {
      parsed.state = {
        ...parsed.state,
        lifecycle: "suspended",
        ...(parsed.state.recoverableFailure !== undefined ? { recoverableFailure: null } : {}),
      };
    }
    if (portableCheckpoint && operation.kind === "read_state" || portableAttachment && operation.kind === "prepare") {
      const identity = operation.kind === "read_state" ? operation.identity : operation.priorIdentity;
      const sourceTaskId = (await readyPortableTaskSource(db, input.companyId, lease.id, identity))?.taskId;
      if (sourceTaskId !== (portableCheckpoint || portableAttachment)) throw new Error("Plugin Runner session ownership changed");
    }
    if (fileOperation) {
      const [current] = await db.select({ lease: environmentLeases, run: heartbeatRuns }).from(environmentLeases)
        .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId), eq(heartbeatRuns.companyId, environmentLeases.companyId)))
        .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId))).limit(1);
      if (!current || current.lease.status !== "active" || current.run?.status !== "running" ||
        current.lease.metadata?.runnerTaskRetiring === true || current.lease.metadata?.runnerTaskExecutionStopped === true ||
        current.lease.expiresAt && current.lease.expiresAt.getTime() <= Date.now()) throw new Error("Plugin Runner file lease expired during transfer");
    }
    if (freshWorkspace && parsed.kind === "description" && parsed.freshWorkspaceVersion !== 1)
      throw new Error("Plugin-provided fresh workspace preparation unavailable");
    if (operation.kind === "prepare" && parsed.kind === "prepared" && parsed.projectAuthChecked === true) {
      noteDriverWarmPrepareProjectAuth(db, plugin.id, metadata.driverKey, true);
    }
    if (operation.kind === "prepare" && parsed.kind === "prepared" && (parsed.projectAuthChecked || parsed.projectAuthCheckAtSubmit)) {
      const harness = operation.requirements.provider === "acpx" ? operation.requirements.settings.acpxAgent : operation.requirements.provider;
      if (!harness) throw new Error("Plugin Runner prepared provider unavailable");
      const provider = harness === "codex" ? "openai" : harness === "claude" ? "anthropic" : harness;
      const saved = await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
        runnerTaskProjectAuthValidation: { configurationId: parsed.launch.configurationId, provider, projectIds,
          ...(parsed.projectAuthChecked ? {} : { atSubmit: true }) },
      })}::jsonb` }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.status, "active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`)).returning({ id: environmentLeases.id });
      if (saved.length !== 1) throw new Error("Plugin Runner project validation lease expired");
    }
    if (operation.kind === "check_project_auth" && parsed.kind === "project_auth") {
      if (parsed.configurationId !== operation.configurationId || parsed.provider !== operation.provider) throw new Error("Plugin Runner project validation identity mismatch");
      if (parsed.allowed) {
        const saved = await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
          runnerTaskProjectAuthValidation: { configurationId: parsed.configurationId, provider: parsed.provider, projectIds },
        })}::jsonb` }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
          eq(environmentLeases.status, "active"), sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`)).returning({ id: environmentLeases.id });
        if (saved.length !== 1) throw new Error("Plugin Runner project validation lease expired");
      }
    }
    if ((parsed.kind === "status" || parsed.kind === "copilot_metadata") && parsed.executionStopped === true) {
      await recordTaskStop(parsed);
    }
    if (operation.kind === "release" || operation.kind === "resume") {
      clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId, leaseId: lease.id });
      await recordRetainedPluginTaskTransition(db, {
        companyId: input.companyId,
        lease,
        runId: run?.id,
        runStatus: run?.status,
        taskId,
        operationKind: operation.kind,
        outcome: parsed.kind === "resume" ? parsed.outcome : undefined,
        identity: operation.identity,
        runner: operation.kind === "resume" ? operation.runner : undefined,
      });
    }
    if (operation.kind === "complete") {
      clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId, leaseId: lease.id });
      if (freshWorkspace && metadata.runnerTaskExecutionStopped === true)
        await releaseProviderRecoveryTransfers(input.companyId, freshWorkspace);
      // The provider attested this task stopped: record the stop receipt now, not when
      // the lease's resources are released. A reusable physical task can back several
      // run leases, so confirm retirement for every owner.
      if (metadata.runnerTaskExecutionStopped === true) {
        const owners=lease.leasePolicy === "reuse_by_environment" ? await db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId,input.companyId),
          eq(environmentLeases.provider,lease.provider!),eq(environmentLeases.providerLeaseId,taskId))) : [lease];
        for(const owner of owners) {
          const receipt=remoteTerminationReceipt(owner,{providerLeaseId:taskId,state:"stopped"});
          if(!receipt) continue;
          await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
            ...(owner.id !== lease.id && owner.status === "retained" ? {status:"released" as const,releasedAt:new Date(),cleanupStatus:"success" as const}:{}),
            metadata:sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({remoteExecutionTermination:receipt,runnerTaskExecutionStopped:true})}::jsonb`,
          }).where(and(eq(environmentLeases.id,owner.id),eq(environmentLeases.providerLeaseId,taskId))), { companyId: owner.companyId, runId: owner.heartbeatRunId ?? undefined });
        }
      }
      await db.update(environmentLeases).set({
        metadata: sql`((case when ${environmentLeases.metadata}->>'runnerTaskPreparationStopped' = 'true'
          then coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskStartup'
          else coalesce(${environmentLeases.metadata}, '{}'::jsonb) end) - 'runnerTaskCleanupDiagnostic') || ${JSON.stringify({
            runnerTaskDispatched: false,
            runnerTaskCompletedTaskId: taskId,
          })}::jsonb`,
      }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.providerLeaseId, taskId), sql`${environmentLeases.metadata}->>'runnerTaskExecutionStopped' = 'true'`));
    }
    return parsed;
  } catch (error) {
    if (error instanceof PluginTaskOwnershipPendingError) throw error;
    // The provider refused to read a retained predecessor session, for example because the agent's computer moved
    // and the session's records stayed with the old one. Only the provider's own status for that task can say the
    // session is gone; a refusal alone never does. A timeout or lost worker leaves the read's outcome unknown.
    if (retainedSourceCheckpointLeaseId && readPluginRpcErrorCodeName(error) === "worker_error") {
      const unavailable = await confirmRetainedCheckpointUnavailable(db, workers, input.companyId, retainedSourceCheckpointLeaseId);
      if (unavailable) throw unavailable;
    }
    const diagnostic = operation.kind === "submit" && operation.resumeFrom ? readEnvironmentTaskErrorDiagnostic(error) : null;
    if (diagnostic) throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Plugin Runner source state unavailable",
      data: environmentTaskErrorData({ status: diagnostic.httpStatus, code: diagnostic.errorCode, reason: diagnostic.reason }),
    });
    throw buildPluginTaskOperationError(operation.kind, error, {
      credentialHandoffReason: readPluginTaskCredentialHandoffFailureReason(error),
      credentialWritebackDiagnostic: readPluginTaskCredentialWritebackDiagnostic(error),
    });
  }
}

/**
 * Returns the confirmed-unavailable checkpoint refusal when the retained source task's provider status attests both
 * `executionStopped: true` and `sessionStateAvailable: false`. Any other answer, or a failed status read, returns
 * undefined so the caller keeps its original error and recovery stays fail-closed.
 */
async function confirmRetainedCheckpointUnavailable(db: Db, workers: Pick<PluginWorkerManager, "getWorker" | "call">,
  companyId: string, sourceLeaseId: string): Promise<Error | undefined> {
  try {
    const status = await executeEnvironmentTask(db, workers, { companyId, leaseId: sourceLeaseId, operation: { kind: "status" },
      keepRetainedSessionWhenUnknown: true });
    if (status.kind !== "status" || status.executionStopped !== true || status.sessionStateAvailable !== false) return undefined;
  } catch {
    return undefined;
  }
  logger.info({ companyId, sourceLeaseId }, "Plugin Runner retained checkpoint confirmed unavailable after a refused read");
  return createUnconfirmedPluginCheckpointError({ executionStopped: true, sessionStateAvailable: false });
}

/** Failure leaves the dispatch marker and provider handle available to cleanup retries. */
export async function settleDispatchedEnvironmentTask(db: Db, workers: PluginWorkerManager, lease: { id: string; companyId: string },
  options: { executionStopObserved?: boolean } = {}): Promise<false | "stopped" | "completed"> {
  clearWarmPreparedLeaseIdentitySynced(db, { companyId: lease.companyId, leaseId: lease.id });
  const [current] = await db.update(environmentLeases).set({
    metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || '{"runnerTaskRetiring":true}'::jsonb`,
  }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId)))
    .returning({ metadata: environmentLeases.metadata, heartbeatRunId: environmentLeases.heartbeatRunId, taskId: environmentLeases.providerLeaseId });
  const startupCleanup = current?.metadata?.runnerTaskStartupCleanup as { requiresPreparationStop?: boolean } | undefined;
  const startup = current?.metadata?.runnerTaskStartup;
  if (startupCleanup && current?.metadata?.runnerTaskExecutionStopped === true && current.metadata.runnerTaskDispatched === false &&
      !current.metadata.runnerTaskAdmissionRejection && !startup &&
      (!startupCleanup.requiresPreparationStop || current.metadata.runnerTaskPreparationStopped === true)) return "completed";
  const recordCleanupFailure = async (
    error: unknown,
    stateInfo: { stage: PluginTaskCleanupStage; terminationConfirmed: boolean },
  ): Promise<never> => {
    const pluginTaskError = readPluginTaskError(error);
    const credentialHandoffReason = readPluginTaskCredentialHandoffFailureReason(error);
    const credentialWritebackDiagnostic = readPluginTaskCredentialWritebackDiagnostic(error);
    const reason: PluginTaskCleanupFailureReason =
      !stateInfo.terminationConfirmed
        ? (pluginTaskError ? "task_operation_unavailable" : "termination_unconfirmed")
        : credentialHandoffReason
          ?? (pluginTaskError ? "task_operation_unavailable" : "cleanup_failed");
    const cleanupDiagnostic: PluginTaskCleanupDiagnostic = {
      stage: stateInfo.stage,
      terminationConfirmed: stateInfo.terminationConfirmed,
      reason,
      ...(pluginTaskError ? { pluginTaskError } : {}),
      ...(credentialWritebackDiagnostic ? { credentialWritebackDiagnostic } : {}),
      recordedAt: new Date().toISOString(),
    };
    await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed",
      failureReason: "plugin_runner_task_cleanup_unconfirmed", releasedAt: new Date(), updatedAt: new Date(),
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ runnerTaskCleanupDiagnostic: cleanupDiagnostic })}::jsonb`,
    }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId))), { companyId: lease.companyId, runId: current?.heartbeatRunId ?? undefined });
    // Log only closed-enum cleanup metadata; never forward raw worker or credential text.
    logger.warn(
      {
        companyId: lease.companyId,
        leaseId: lease.id,
        runId: current?.heartbeatRunId ?? undefined,
        ...cleanupDiagnostic,
      },
      "Plugin Runner task cleanup failed; retaining lease for cleanup",
    );
    throw pluginRunnerTaskCleanupError({
      message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
      reason,
      cleanupDiagnostic: cleanupDiagnostic as unknown as Record<string, unknown>,
      ...(pluginTaskError ? { pluginTaskError: pluginTaskError as unknown as Record<string, unknown> } : {}),
    });
  };
  if (current?.metadata?.runnerTaskDispatched !== true && !startup && !startupCleanup) {
    if (current?.metadata) {
      try {
        await settlePluginTaskCredentialHandoff(db, {
          companyId: lease.companyId, leaseId: lease.id, expectedTaskId: current.taskId ?? undefined,
        }, current.metadata, accountIdentity =>
          fetchPluginTaskCredentialSnapshot(db, workers, {
            companyId: lease.companyId,
            leaseId: lease.id,
            expectedTaskId: current.taskId ?? undefined,
            accountIdentity,
          }));
        if (current.metadata.runnerTaskCleanupDiagnostic !== undefined) {
          await db.update(environmentLeases).set({
            metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskCleanupDiagnostic'`,
          }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId)));
        }
      } catch (error) {
        await recordCleanupFailure(error, {
          stage: "complete",
          terminationConfirmed: current.metadata.runnerTaskExecutionStopped === true,
        });
      }
    }
    return current?.metadata?.runnerTaskExecutionStopped === true ? "stopped" : false;
  }
  const scope = { companyId: lease.companyId, leaseId: lease.id };
  let stage: PluginTaskCleanupStage = "status";
  let terminationConfirmed = false;
  try {
    const contextId = (startupCleanup as { contextId?: unknown } | undefined)?.contextId ?? (startup as { contextId?: unknown } | undefined)?.contextId;
    const draining = typeof contextId === "string" ? workers.drainStartup?.(contextId) : undefined;
    void draining?.catch(() => undefined);
    const confirmed = (state?: Awaited<ReturnType<typeof executeEnvironmentTask>>) => state?.kind === "status" && state.executionStopped === true &&
      (!(startup || startupCleanup?.requiresPreparationStop) || state.preparationStopped === true);
    let state = options.executionStopObserved === true
      ? await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "status" } }) : undefined;
    if (!confirmed(state)) {
      stage = "stop";
      await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "stop" } });
      stage = "status";
      state = await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "status" } });
    }
    if (!confirmed(state)) throw new Error("Plugin Runner termination is unconfirmed");
    terminationConfirmed = true;
    stage = "drain_startup";
    await draining;
    stage = "complete";
    await executeEnvironmentTask(db, workers, { ...scope, operation: { kind: "complete" } });
    return "completed";
  } catch (error) {
    return await recordCleanupFailure(error, { stage, terminationConfirmed });
  }
}
