import { createReusableLeaseHandoff, preserveReusableLeaseHandoff, SUPERSEDED_REUSABLE_SANDBOX_KEY, withoutReusableLeaseHandoff } from "./environment-lease-handoff.js";
import {
  clearWarmPreparedLeaseIdentitySynced,
  ensureWarmSyncedLeaseIdentityCacheHooks,
} from "./plugin-task-ownership.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { clearRemoteWorkspaceLocationForReleasedLease } from "./remote-workspace-snapshot-retention.js";
import { notifyNativeEnvironmentSettlement } from "./native-environment-settlement-notifications.js";
import { nativeHarnessBackupScopeHint } from "./native-harness-backup-expiration-notifications.js";
import { notifyRetainedNativeSessionCleanup } from "./retained-native-session-cleanup-notifications.js";
import { notifyChatInboundWakeNotices } from "./chat-inbound-wake-notice-notifications.js";
import { notifyEnvironmentCleanup } from "./environment-cleanup-notifications.js";
import { notifyDeferredExecutionWork } from "./deferred-execution-notifications.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "./delivery-work-notifications.js";
import { ISSUE_RECOVERY_TASK_QUEUES } from "./issue-recovery-notifications.js";
import {
  DATABASE_WORK_CHANNEL,
  publishDatabaseWorkSettled,
  withSingleStatementDatabaseWork,
} from "@paperclipai/db/work-signals";
import { legacyControllerBootId } from "./legacy-controller-lease.js";
import { withoutCleanupVerification } from "./cleanup-verification-proof.js";
import { withEnvironmentLeaseController } from "./environment-lease-controller.js";
import { retryTransientLockContention } from "./transient-lock-contention.js";
import { randomUUID } from "node:crypto";

import { SANDBOX_PLATFORM_PROBE_METADATA_KEY } from "./environment-custom-image-runtime.js";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { reusableSandboxNotKeptAfterReplacementSql } from "./reusable-sandbox-kept-marker.js";
import type { Db } from "@paperclipai/db";
import {
  agents,
  builtInManagedResources,
  companies,
  companySecretBindings,
  environmentAccessMembers,
  environmentCustomImageSetupSessions,
  environmentLeases,
  sandboxCreationOperations,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  instanceSettings,
  issues,
  plugins,
  projects,
  teams,
} from "@paperclipai/db";
import { RETIRED_BUNDLED_PLUGIN_ALIASES } from "./bundled-plugins.js";
import {
  ENVIRONMENT_DRIVERS,
  ENVIRONMENT_LEASE_CLEANUP_STATUSES,
  ENVIRONMENT_LEASE_POLICIES,
  ENVIRONMENT_LEASE_STATUSES,
  ENVIRONMENT_STATUSES,
  type CreateEnvironment,
  type Environment,
  type EnvironmentDeleteBlastRadius,
  type EnvironmentDeleteBlockedReason,
  type EnvironmentLease,
  type EnvironmentLeaseCleanupStatus,
  type EnvironmentLeasePolicy,
  type EnvironmentLeaseStatus,
  type UpdateEnvironment,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { inUuidArray } from "../database-id-filter.js";
import { logActivity } from "./activity-log.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { getManagedInstanceConfig } from "./managed-config.js";
import {
  resourceStatus,
  stockHash,
  type ManagedResourceStockStatus,
} from "./managed-resource-drift.js";
import {
  archiveManagedPluginEnvironment as archiveManagedPluginEnvironmentRow,
  ensureManagedPluginEnvironment as ensureManagedPluginEnvironmentRow,
  findManagedPluginEnvironment as findManagedPluginEnvironmentRow,
  MANAGED_PLUGIN_DECLARATION_ORDER_METADATA_KEY,
  MANAGED_PLUGIN_ENVIRONMENT_MARKER_KEY,
  MANAGED_PLUGIN_INSTANCE_DEFAULT_METADATA_KEY,
  managedPluginEnvironmentMarker,
  selectManagedExecutionEnvironment,
  type ManagedPluginEnvironmentInput,
  type ManagedPluginEnvironmentReconcileAction,
} from "./managed-plugin-environments.js";
import { MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY } from "./managed-environment-archive.js";

/** Lease policies whose sandbox outlives its run: a reusable warm sandbox, and a
 * retain-on-failure sandbox kept stopped as a workspace-restore source. The
 * delete blast radius, the atomic delete guard and the consented teardown must
 * all use this one list, or a delete can orphan a sandbox. */
export const KEPT_SANDBOX_LEASE_POLICIES = ["reuse_by_environment", "retain_on_failure"] as const;

/**
 * Record a started sandbox as its creation operation's lease. The provider has
 * already created the sandbox, so losing a lock race here must not fail the
 * run. This transaction locks the run row, then the lease insert takes a
 * key-share lock on its parent issue and workspace; a writer holding one of
 * those and then waiting for the run closes a lock cycle and PostgreSQL aborts
 * this transaction. The rollback is whole (the operation stays `pending` and
 * no lease row exists), so a bounded fresh attempt re-proves every check.
 * `attach` must therefore only write through `tx`.
 */
export async function attachSandboxCreation(db: Db, id: string, scope: { companyId: string; environmentId: string; heartbeatRunId?: string | null },
  attach: (tx: Db, operation: typeof sandboxCreationOperations.$inferSelect) => Promise<EnvironmentLease>): Promise<EnvironmentLease> {
  return retryTransientLockContention(() => db.transaction(async tx => {
    await assertEnvironmentCompanyBinding(tx as unknown as Db, scope.environmentId, scope.companyId);
    const [operation] = await tx.select().from(sandboxCreationOperations)
      .where(and(eq(sandboxCreationOperations.id, id), eq(sandboxCreationOperations.companyId, scope.companyId),
        eq(sandboxCreationOperations.originalEnvironmentId, scope.environmentId))).for("update");
    if (scope.heartbeatRunId) {
      const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, scope.heartbeatRunId), eq(heartbeatRuns.companyId, scope.companyId), eq(heartbeatRuns.status, "running"),
      )).for("update");
      if (!run || operation?.runId !== scope.heartbeatRunId) throw new Error("Sandbox creation run authority changed");
    }
    if (operation?.state === "attached" && operation.leaseId) {
      const existing = await environmentService(tx as unknown as Db).getLeaseById(operation.leaseId);
      if (existing?.status === "active") return existing;
    }
    if (!operation || operation.state !== "pending") throw new Error("Sandbox creation ownership has already transferred");
    const lease = await attach(tx as unknown as Db, operation);
    await notifyEnvironmentCleanup(tx, { companyId: scope.companyId, runId: operation.runId });
    await tx.update(sandboxCreationOperations).set({ state: "attached", leaseId: lease.id, updatedAt: new Date() })
      .where(eq(sandboxCreationOperations.id, id));
    return lease;
  }));
}

export async function assertEnvironmentCompanyBinding(
  db: Db,
  environmentId: string,
  companyId: string,
  options?: { inTransaction?: boolean },
): Promise<void> {
  const [envRows, bindingRows] = await Promise.all([
    db.select({ id: environments.id }).from(environments)
      .where(eq(environments.id, environmentId)).for("update"),
    db.select({ companyId: builtInManagedResources.companyId }).from(builtInManagedResources)
      .where(and(eq(builtInManagedResources.resourceKind, "environment"), eq(builtInManagedResources.resourceId, environmentId))),
  ]);
  const envExists = Boolean(envRows[0]);
  const bindings = bindingRows;
  if (!envExists) throw new Error("Sandbox creation environment no longer exists");
  if (bindings.length && !bindings.some(binding => binding.companyId === companyId)) {
    throw forbidden("The selected environment belongs to another company.", { code: "environment_company_mismatch" });
  }
}

type EnvironmentRow = typeof environments.$inferSelect;
type EnvironmentLeaseRow = typeof environmentLeases.$inferSelect;

function buildReusableLeaseAcquireNotificationPairs(
  companyId: string,
  heartbeatRunId: string | null,
): Array<[DeliveryQueue, string]> {
  const companyHint = JSON.stringify({ companyId });
  const pairs: Array<[DeliveryQueue, string]> = [];
  if (heartbeatRunId) {
    pairs.push(
      [
        DELIVERY_QUEUES.nativeHarnessBackupExpiration,
        nativeHarnessBackupScopeHint({ companyId, runId: heartbeatRunId }),
      ],
      [
        DELIVERY_QUEUES.nativeEnvironmentSettlement,
        JSON.stringify({ companyId, runId: heartbeatRunId }),
      ],
    );
  }
  for (const queue of [
    DELIVERY_QUEUES.orphanBlockers,
    DELIVERY_QUEUES.activeRecoveryActions,
    DELIVERY_QUEUES.taskWatchdogs,
  ] as const) {
    pairs.push([queue, companyHint]);
  }
  for (const queue of ISSUE_RECOVERY_TASK_QUEUES) {
    pairs.push([queue, companyHint]);
  }
  pairs.push(
    [DELIVERY_QUEUES.managedChannelPools, companyHint],
    [DELIVERY_QUEUES.externalConversationSettlement, companyHint],
    [DELIVERY_QUEUES.chatInboundWakeNotices, companyHint],
    [DELIVERY_QUEUES.chatFailedRetryNotices, companyHint],
  );
  return pairs;
}

function toCteDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  return value instanceof Date ? value : new Date(String(value));
}

function mapRawCteEnvironmentLeaseRow(raw: {
  id: string;
  companyId: string;
  environmentId: string;
  executionWorkspaceId: string | null;
  issueId: string | null;
  heartbeatRunId: string | null;
  status: string;
  leasePolicy: string;
  provider: string | null;
  providerLeaseId: string | null;
  acquiredAt: Date | string;
  lastUsedAt: Date | string;
  expiresAt: Date | string | null;
  releasedAt: Date | string | null;
  failureReason: string | null;
  cleanupStatus: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}): EnvironmentLeaseRow {
  return {
    id: raw.id,
    companyId: raw.companyId,
    environmentId: raw.environmentId,
    executionWorkspaceId: raw.executionWorkspaceId ?? null,
    issueId: raw.issueId ?? null,
    heartbeatRunId: raw.heartbeatRunId ?? null,
    status: raw.status,
    leasePolicy: raw.leasePolicy,
    provider: raw.provider ?? null,
    providerLeaseId: raw.providerLeaseId ?? null,
    acquiredAt: toCteDate(raw.acquiredAt)!,
    lastUsedAt: toCteDate(raw.lastUsedAt)!,
    expiresAt: toCteDate(raw.expiresAt),
    releasedAt: toCteDate(raw.releasedAt),
    failureReason: raw.failureReason ?? null,
    cleanupStatus: raw.cleanupStatus ?? null,
    metadata:
      raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
        ? raw.metadata
        : null,
    createdAt: toCteDate(raw.createdAt)!,
    updatedAt: toCteDate(raw.updatedAt)!,
  };
}
const DEFAULT_LOCAL_ENVIRONMENT_NAME = "Local";
const DEFAULT_LOCAL_ENVIRONMENT_DESCRIPTION =
  "Default execution environment for Paperclip runs on this machine.";

const DEFAULT_KUBERNETES_ENVIRONMENT_NAME = "Kubernetes Sandbox";
const DEFAULT_KUBERNETES_ENVIRONMENT_DESCRIPTION =
  "Managed Kubernetes sandbox environment for hosted tenant execution.";
/** Provider key (== plugin driverKey) of the first-party Kubernetes sandbox provider. */
const KUBERNETES_PROVIDER_KEY = "kubernetes";
/** Legacy lookup marker for the instance-wide managed Kubernetes environment. */
const KUBERNETES_MANAGED_MARKER = "managedKubernetesSandbox";
const ACTIVE_CUSTOM_IMAGE_SETUP_STATUSES = ["starting", "waiting_for_user", "capturing"] as const;

/**
 * Configuration accepted by `ensureKubernetesEnvironment`. Mirrors the keys of
 * the kubernetes sandbox-provider `configSchema` that an operator typically
 * pins for a hosted cloud instance. Stored verbatim in `environment.config`
 * (the plugin validates/defaults it via `kubernetesProviderConfigSchema` at
 * lease time); `provider` is always forced to "kubernetes".
 */
export interface KubernetesEnvironmentConfigInput {
  backend?: "sandbox-cr" | "job";
  inCluster?: boolean;
  runtimeClassName?: string;
  egressMode?: "cilium" | "standard";
  egressAllowFqdns?: string[];
  egressAllowCidrs?: string[];
  namespacePrefix?: string;
  imageRegistry?: string;
  adapterType?: string;
  /**
   * Sandbox lease RPC timeout in milliseconds. Read at lease time by
   * `resolvePluginSandboxRpcTimeoutMs` to extend the worker-manager call
   * timeout when acquiring a lease may take minutes (e.g. a cold node
   * scale-up on an autoscale-to-zero pool). Stored verbatim in the
   * environment config and validated by the sandbox config schema.
   */
  timeoutMs?: number;
  adapters?: import("@paperclipai/shared").AdapterRegistryEntry[];
  [key: string]: unknown;
}

/**
 * Input to `ensureManagedSandboxEnvironment`. Provider-agnostic: `provider`
 * is the sandbox plugin's driver key and is forced into `config.provider`;
 * the rest of `config` is stored verbatim for the plugin to validate at
 * lease time.
 */
export interface ManagedSandboxEnvironmentInput {
  /** Company whose managed-resource binding should be reconciled. Omit at instance boot to bind every company. */
  companyId?: string;
  name: string;
  description?: string;
  /** Sandbox provider key (the plugin's driverKey, e.g. "kubernetes", "daytona"). */
  provider: string;
  config?: Record<string, unknown>;
  /**
   * Extra metadata markers stamped on the managed row (e.g. the legacy
   * kubernetes marker `managedKubernetesSandbox` that
   * `findKubernetesEnvironment` keys on).
   */
  extraMetadata?: Record<string, unknown>;
  /** Version label recorded with the stock binding; hashes remain the drift authority. */
  stockVersion?: string;
  platformFullyManaged?: boolean;
  /**
   * Declares stock fields (name, description, config, managed metadata, status)
   * caller-owned, replacing operator edits and resetting the baseline. envVars
   * and unrelated metadata remain operator-owned. Operator archives take
   * precedence; only a reconciler-owned archive may be reactivated.
   */
  applyOverOperatorEdits?: boolean;
}

export type ManagedSandboxEnvironmentReconcileAction =
  | "added"
  | "updated"
  | "unchanged"
  | "skipped";

export interface ManagedSandboxEnvironmentReconcileResult {
  environment: Environment;
  action: ManagedSandboxEnvironmentReconcileAction;
  /** Classification observed before this reconciliation wrote anything. */
  stockStatus: ManagedResourceStockStatus;
  /** True only when operator drift prevented the available stock update. */
  updateAvailable: boolean;
  stockHash: string;
}

function cloneRecord(value: unknown, fallback: Record<string, unknown> | null = null): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const record = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, "__proto__")) {
    return { ...record };
  }
  return Object.assign({}, record);
}

function readEnum<T extends string>(value: string | null, allowed: readonly T[], fieldName: string): T | null {
  if (value === null) return null;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`Unexpected ${fieldName} value: ${value}`);
}

function hasConstraintName(error: unknown, constraintName: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    constraint?: unknown;
    constraint_name?: unknown;
    cause?: unknown;
  };
  return candidate.constraint === constraintName
    || candidate.constraint_name === constraintName
    || hasConstraintName(candidate.cause, constraintName);
}

function toEnvironment(row: EnvironmentRow): Environment {
  const driver = readEnum(row.driver, ENVIRONMENT_DRIVERS, "environment driver") ?? "local";
  const config = cloneRecord(row.config) ?? {};
  let metadata = cloneRecord(row.metadata);
  if (
    driver === "plugin" &&
    metadata?.managedByPaperclip === true &&
    typeof metadata?.[MANAGED_PLUGIN_ENVIRONMENT_MARKER_KEY] === "string"
  ) {
    try {
      const specs = getManagedInstanceConfig()?.pluginEnvironments ?? [];
      const marker = metadata[MANAGED_PLUGIN_ENVIRONMENT_MARKER_KEY];
      const specIndex = specs.findIndex(
        (spec) =>
          managedPluginEnvironmentMarker(spec) === marker &&
          config.pluginKey === spec.pluginKey &&
          config.driverKey === spec.driverKey,
      );
      if (specIndex >= 0) {
        const spec = specs[specIndex]!;
        metadata = {
          ...metadata,
          ...(metadata[MANAGED_PLUGIN_DECLARATION_ORDER_METADATA_KEY] === undefined
            ? { [MANAGED_PLUGIN_DECLARATION_ORDER_METADATA_KEY]: specIndex }
            : {}),
          ...(spec.instanceDefault && metadata[MANAGED_PLUGIN_INSTANCE_DEFAULT_METADATA_KEY] === undefined
            ? { [MANAGED_PLUGIN_INSTANCE_DEFAULT_METADATA_KEY]: true }
            : {}),
        };
      }
    } catch {
      // Malformed managed-config env is rejected by startup/config tests; leave row metadata untouched.
    }
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    driver,
    status: readEnum(row.status, ENVIRONMENT_STATUSES, "environment status") ?? "active",
    config,
    envVars: cloneRecord(row.envVars) ?? {},
    metadata,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } as Environment;
}

type EnvironmentListFilters = {
  status?: string;
  driver?: string;
};

function resolveListFilters(
  companyIdOrFilters?: string | EnvironmentListFilters,
  maybeFilters?: EnvironmentListFilters,
): EnvironmentListFilters {
  if (typeof companyIdOrFilters === "string") {
    return maybeFilters ?? {};
  }
  return companyIdOrFilters ?? {};
}

function resolveCreateInput(
  companyIdOrInput: string | CreateEnvironment,
  maybeInput?: CreateEnvironment,
): CreateEnvironment {
  if (typeof companyIdOrInput === "string") {
    if (!maybeInput) throw new Error("Create environment input is required");
    return maybeInput;
  }
  return companyIdOrInput;
}

function resolveKubernetesConfig(
  companyIdOrConfig: string | KubernetesEnvironmentConfigInput,
  maybeConfig?: KubernetesEnvironmentConfigInput,
): KubernetesEnvironmentConfigInput {
  if (typeof companyIdOrConfig === "string") {
    if (!maybeConfig) throw new Error("Kubernetes environment config is required");
    return maybeConfig;
  }
  return companyIdOrConfig;
}

export function toEnvironmentLease(row: EnvironmentLeaseRow): EnvironmentLease {
  return {
    id: row.id,
    companyId: row.companyId,
    environmentId: row.environmentId,
    executionWorkspaceId: row.executionWorkspaceId ?? null,
    issueId: row.issueId ?? null,
    heartbeatRunId: row.heartbeatRunId ?? null,
    status: readEnum(row.status, ENVIRONMENT_LEASE_STATUSES, "environment lease status") ?? "active",
    leasePolicy: readEnum(row.leasePolicy, ENVIRONMENT_LEASE_POLICIES, "environment lease policy") ?? "ephemeral",
    provider: row.provider ?? null,
    providerLeaseId: row.providerLeaseId ?? null,
    acquiredAt: row.acquiredAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt ?? null,
    releasedAt: row.releasedAt ?? null,
    failureReason: row.failureReason ?? null,
    cleanupStatus: readEnum(
      row.cleanupStatus,
      ENVIRONMENT_LEASE_CLEANUP_STATUSES,
      "environment lease cleanup status",
    ),
    metadata: cloneRecord(row.metadata),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function countFromRows(rows: Array<{ count: number | string | null | undefined }>): number {
  return Number(rows[0]?.count ?? 0);
}

const fastRotatedControllerFencedLeases = new WeakSet<EnvironmentLease>();

/**
 * True only for the exact `EnvironmentLease` object returned by
 * `tryFastRotateAttachedPluginTaskLease`, proving that the single-statement CTE
 * atomically verified `heartbeat_runs.status = 'running'` and active controller
 * lease ownership. Never inferred from lease metadata (which slow-path
 * `environmentResumeLease` + `acquireLease` reuse also populates).
 */
export function isFastRotatedControllerFencedLease(
  lease: EnvironmentLease | null | undefined,
): boolean {
  return Boolean(lease && fastRotatedControllerFencedLeases.has(lease));
}

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type EnvironmentWriteDb = Pick<Db | DbTransaction, "select" | "insert" | "update" | "delete">;

const MANAGED_ENVIRONMENT_BUNDLE_KEY = "managed-sandbox-environment";
const MANAGED_ENVIRONMENT_RESOURCE_KIND = "environment";
const MANAGED_ENVIRONMENT_RESOURCE_KEY = "managed-sandbox";
const MANAGED_ENVIRONMENT_STOCK_VERSION = "managed-environment-v1";
const MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_DEFAULTS_KEY = "_paperclipManagedArchiveToken";

function managedEnvironmentBaselineDefaults(
  defaultsJson: Record<string, unknown>,
): Record<string, unknown> {
  const baseline = { ...defaultsJson };
  delete baseline[MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_DEFAULTS_KEY];
  return baseline;
}

function withoutManagedEnvironmentArchiveToken(
  metadata: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!metadata) return null;
  const next = { ...metadata };
  delete next[MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY];
  return next;
}

function managedMetadataKeys(
  desiredMetadata: Record<string, unknown>,
  bindings: Array<{ defaultsJson: Record<string, unknown> }>,
): string[] {
  const keys = new Set([
    "managedByPaperclip",
    "managedSandboxProvider",
    KUBERNETES_MANAGED_MARKER,
    ...Object.keys(desiredMetadata),
  ]);
  for (const binding of bindings) {
    const metadata = cloneRecord(binding.defaultsJson.metadata);
    for (const key of Object.keys(metadata ?? {})) keys.add(key);
  }
  return [...keys].sort((left, right) => left.localeCompare(right));
}

function managedEnvironmentStock(input: {
  name: string;
  description: string | null;
  config: Record<string, unknown>;
  metadata: Record<string, unknown> | null;
  status: string;
}, metadataKeys: readonly string[]): Record<string, unknown> {
  const metadata = input.metadata ?? {};
  return {
    name: input.name,
    description: input.description,
    config: input.config,
    metadata: Object.fromEntries(
      metadataKeys.map((key) => [key, Object.prototype.hasOwnProperty.call(metadata, key) ? metadata[key] : null]),
    ),
    status: input.status,
  };
}

function mergeManagedEnvironmentMetadata(
  current: Record<string, unknown> | null,
  desired: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const merged = { ...(current ?? {}) };
  for (const key of keys) {
    const value = Object.prototype.hasOwnProperty.call(desired, key) ? desired[key] : null;
    if (value === null || value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

function preserveInvalidatedSnapshotProofs(replacement: SQL): SQL {
  const proofs = sql`(select coalesce(jsonb_object_agg(entry.key, entry.value || '{"invalidated":true}'::jsonb), '{}'::jsonb)
    from jsonb_each(coalesce(${environments.metadata}->${SANDBOX_PLATFORM_PROBE_METADATA_KEY}, '{}'::jsonb)) as entry
    where entry.value->>'v' = '2')`;
  return sql`case when ${proofs} = '{}'::jsonb then ${replacement}
    else coalesce(${replacement}, '{}'::jsonb) || jsonb_build_object(${SANDBOX_PLATFORM_PROBE_METADATA_KEY}::text, ${proofs}) end`;
}

export function environmentService(db: Db) {
  ensureWarmSyncedLeaseIdentityCacheHooks(db);
  /**
   * Idempotently ensure THE Paperclip-managed sandbox environment for this
   * instance, configured for an arbitrary sandbox provider plugin. Mirrors
   * `ensureLocalEnvironment`; the partial unique index
   * `environments_managed_sandbox_idx` enforces at most one managed sandbox
   * row per instance, so this function owns that single slot regardless of
   * provider:
   *
   * - A stock-controlled managed row advances to a new stock hash in the same
   *   transaction as its managed fields, including provider switches.
   * - A stock-current row is returned without an environment write.
   * - An operator-modified or previously unmanaged row is preserved unless the
   *   caller opts into replacing its stock fields. Operator-owned fields are
   *   excluded from the baseline.
   */
  const ensureManagedSandboxEnvironment = async (
    input: ManagedSandboxEnvironmentInput,
  ): Promise<ManagedSandboxEnvironmentReconcileResult> => {
    const desiredConfig: Record<string, unknown> = {
      ...(input.config ?? {}),
      provider: input.provider,
    };
    const desiredMetadata: Record<string, unknown> = {
      managedByPaperclip: true,
      managedSandboxProvider: input.provider,
      ...(input.extraMetadata ?? {}),
    };
    if (desiredMetadata[KUBERNETES_MANAGED_MARKER] !== true) {
      desiredMetadata[KUBERNETES_MANAGED_MARKER] = null;
    }

    let activityCompanyIds: string[] = [];
    let trackingInitialized = false;
    let providerReactivated = false;
    const reconciliation = await db.transaction(
      async (tx): Promise<ManagedSandboxEnvironmentReconcileResult> => {
        const companyIds = input.companyId
          ? [input.companyId]
          : await tx.select({ id: companies.id }).from(companies).then((rows) => rows.map((row) => row.id));
        activityCompanyIds = companyIds;

        // Take the sandbox-row lock BEFORE reading the stock bindings. Two
        // passes can reconcile the same slot concurrently (the boot ensure and
        // the async provider-recovery reactivation, or two app builds during a
        // rolling deploy). Concurrent passes serialize on this lock, and under
        // READ COMMITTED each later statement sees a fresh snapshot — so a pass
        // that blocks here then reads the bindings the winning pass committed,
        // not a snapshot from before it waited. Reading bindings first left a
        // window where a waiting pass compared the winner's fresh row against
        // its own stale binding hash, misclassified the mismatch as
        // `operator_modified`, and — once `platformFullyManaged` turns that
        // into an update — rolled the row back to its own older stock.
        const sandboxRows = await tx
          .select()
          .from(environments)
          .where(eq(environments.driver, "sandbox"))
          .for("update");

        const bindingConditions = and(
          eq(builtInManagedResources.bundleKey, MANAGED_ENVIRONMENT_BUNDLE_KEY),
          eq(builtInManagedResources.resourceKind, MANAGED_ENVIRONMENT_RESOURCE_KIND),
          eq(builtInManagedResources.resourceKey, MANAGED_ENVIRONMENT_RESOURCE_KEY),
          ...(companyIds.length > 0 ? [inArray(builtInManagedResources.companyId, companyIds)] : []),
        );
        const bindings = companyIds.length > 0
          ? await tx.select().from(builtInManagedResources).where(bindingConditions)
          : [];
        trackingInitialized = bindings.length < companyIds.length;
        const keys = managedMetadataKeys(desiredMetadata, bindings);

        let row = sandboxRows.find(
          (candidate) => (candidate.metadata as Record<string, unknown> | null)?.managedByPaperclip === true,
        ) ?? sandboxRows.find((candidate) => candidate.name === input.name) ?? null;

        const writeBindings = async (
          environmentId: string,
          stockVersion: string,
          installedStockHash: string,
          defaultsJson: Record<string, unknown>,
          replace: boolean,
        ) => {
          const targetCompanyIds = replace
            ? companyIds
            : companyIds.filter(
              (companyId) => !bindings.some((binding) => binding.companyId === companyId),
            );
          if (targetCompanyIds.length === 0) return;
          const values = targetCompanyIds.map((companyId) => ({
            companyId,
            bundleKey: MANAGED_ENVIRONMENT_BUNDLE_KEY,
            resourceKind: MANAGED_ENVIRONMENT_RESOURCE_KIND,
            resourceKey: MANAGED_ENVIRONMENT_RESOURCE_KEY,
            resourceId: environmentId,
            stockVersion,
            stockHash: installedStockHash,
            defaultsJson,
          }));
          const insert = tx.insert(builtInManagedResources).values(values);
          if (!replace) {
            await insert.onConflictDoNothing({
              target: [
                builtInManagedResources.companyId,
                builtInManagedResources.bundleKey,
                builtInManagedResources.resourceKind,
                builtInManagedResources.resourceKey,
              ],
            });
            return;
          }
          await insert.onConflictDoUpdate({
            target: [
              builtInManagedResources.companyId,
              builtInManagedResources.bundleKey,
              builtInManagedResources.resourceKind,
              builtInManagedResources.resourceKey,
            ],
            set: {
              resourceId: environmentId,
              stockVersion,
              stockHash: installedStockHash,
              defaultsJson,
              updatedAt: new Date(),
            },
          });
        };

        const refreshAttachedBindings = async (
          environmentId: string,
          stockVersion: string,
          installedStockHash: string,
          defaultsJson: Record<string, unknown>,
          onlyStale = false,
        ) => {
          await tx
            .update(builtInManagedResources)
            .set({
              stockVersion,
              stockHash: installedStockHash,
              defaultsJson,
              updatedAt: new Date(),
            })
            .where(and(
              eq(builtInManagedResources.bundleKey, MANAGED_ENVIRONMENT_BUNDLE_KEY),
              eq(builtInManagedResources.resourceKind, MANAGED_ENVIRONMENT_RESOURCE_KIND),
              eq(builtInManagedResources.resourceKey, MANAGED_ENVIRONMENT_RESOURCE_KEY),
              eq(builtInManagedResources.resourceId, environmentId),
              ...(onlyStale ? [ne(builtInManagedResources.stockHash, installedStockHash)] : []),
            ));
        };

        if (!row) {
          const nameOwner = await tx
            .select()
            .from(environments)
            .where(eq(environments.name, input.name))
            .then((rows) => rows[0] ?? null);
          if (nameOwner && nameOwner.driver !== "sandbox") {
            throw new Error(
              `Failed to ensure managed sandbox environment: environment "${input.name}" already exists with driver "${nameOwner.driver}"`,
            );
          }
          const now = new Date();
          const inserted = await tx
            .insert(environments)
            .values({
              name: input.name,
              description: input.description ?? null,
              driver: "sandbox",
              status: "active",
              config: desiredConfig,
              envVars: {},
              metadata: mergeManagedEnvironmentMetadata(null, desiredMetadata, keys),
              createdAt: now,
              updatedAt: now,
            })
            // Either the managed-slot partial index or the global name index
            // can select the concurrent winner. Treat both as convergence and
            // reselect that winner under lock below.
            .onConflictDoNothing()
            .returning()
            .then((rows) => rows[0] ?? null);
          if (inserted) {
            const stock = managedEnvironmentStock({
              name: inserted.name,
              description: inserted.description ?? null,
              config: inserted.config,
              metadata: inserted.metadata,
              status: inserted.status,
            }, keys);
            const latestStockHash = stockHash(stock);
            await writeBindings(
              inserted.id,
              input.stockVersion ?? MANAGED_ENVIRONMENT_STOCK_VERSION,
              latestStockHash,
              stock,
              true,
            );
            return {
              environment: toEnvironment(inserted),
              action: "added",
              stockStatus: "missing",
              updateAvailable: false,
              stockHash: latestStockHash,
            };
          }
          row = await tx
            .select()
            .from(environments)
            .where(eq(environments.driver, "sandbox"))
            .for("update")
            .then(
              (rows) => rows.find(
                (candidate) => (candidate.metadata as Record<string, unknown> | null)?.managedByPaperclip === true,
              ) ?? null,
            );
          if (!row) throw new Error("Failed to ensure managed sandbox environment");
        }

        const nameOwner = await tx
          .select({ id: environments.id })
          .from(environments)
          .where(eq(environments.name, input.name))
          .then((rows) => rows[0] ?? null);
        const desiredName = nameOwner && nameOwner.id !== row.id ? row.name : input.name;
        const desiredStock = managedEnvironmentStock({
          name: desiredName,
          description: input.description ?? null,
          config: desiredConfig,
          metadata: desiredMetadata,
          status: "active",
        }, keys);
        const latestStockHash = stockHash(desiredStock);
        const currentStock = managedEnvironmentStock({
          name: row.name,
          description: row.description ?? null,
          config: row.config,
          metadata: row.metadata,
          status: row.status,
        }, keys);
        const currentHash = stockHash(currentStock);
        const matchingBindings = bindings.filter((binding) => binding.resourceId === row!.id);
        const rowArchiveToken = (row.metadata as Record<string, unknown> | null)
          ?.[MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY];
        let stockStatus = resourceStatus({
          resourceId: row.id,
          currentHash,
          bindingStockHash: matchingBindings[0]?.stockHash ?? null,
          latestStockHash,
        });
        if (stockStatus === "operator_modified") {
          const stockControlledBinding = matchingBindings.find(
            (binding) => resourceStatus({
              resourceId: row!.id,
              currentHash,
              bindingStockHash: binding.stockHash,
              latestStockHash,
            }) === "stock_update_available",
          );
          if (stockControlledBinding) stockStatus = "stock_update_available";
        }
        const operatorReaffirmedArchive = row.status === "archived" && matchingBindings.some(
          (binding) => {
            const bindingToken = binding.defaultsJson[MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_DEFAULTS_KEY];
            return binding.defaultsJson.status === "archived" &&
              typeof bindingToken === "string" &&
              bindingToken !== rowArchiveToken;
          },
        );
        if (operatorReaffirmedArchive) stockStatus = "operator_modified";
        // Status alone cannot prove archive ownership. An operator's later
        // archive clears the row token, even if the row was already archived.
        const archivedByReconciler = row.status === "archived" &&
          typeof rowArchiveToken === "string" &&
          matchingBindings.some((binding) => {
            const bindingDefaults = binding.defaultsJson;
            return bindingDefaults.status === "archived" &&
              bindingDefaults[MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_DEFAULTS_KEY] === rowArchiveToken;
          });
        // Keep the observed stockStatus so activity records disclose overwrites.
        // Manifest ownership does not grant permission to undo operator archives.
        // Only a row carrying the managed marker is Paperclip's to replace. A
        // binding alone is not proof: the skipped path below also binds an
        // operator-created same-name row.
        const ownedByPaperclip =
          (row.metadata as Record<string, unknown> | null)?.managedByPaperclip === true;
        const applyOverOperatorEdits = stockStatus === "operator_modified" &&
          input.applyOverOperatorEdits === true &&
          ownedByPaperclip &&
          (row.status !== "archived" || (archivedByReconciler && !operatorReaffirmedArchive));
        if (applyOverOperatorEdits && row.status === "archived") providerReactivated = true;

        const platformOwnedRow = row.metadata?.managedByPaperclip === true;
        const platformArchivedRow = row.status === "archived" &&
          typeof rowArchiveToken === "string" &&
          matchingBindings.some((binding) =>
            binding.defaultsJson.status === "archived" &&
            binding.defaultsJson[MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_DEFAULTS_KEY] === rowArchiveToken,
          );
        if (
          input.platformFullyManaged &&
          stockStatus === "operator_modified" &&
          !operatorReaffirmedArchive &&
          platformOwnedRow &&
          (row.status === "active" || platformArchivedRow)
        ) {
          stockStatus = "stock_update_available";
        }

        if (stockStatus === "operator_modified" && !applyOverOperatorEdits) {
          const baseline = matchingBindings[0];
          let baselineDefaults = baseline
            ? managedEnvironmentBaselineDefaults(baseline.defaultsJson)
            : desiredStock;
          let baselineHash = baseline?.stockHash ?? latestStockHash;

          // Without manifest ownership, provider recovery restores availability
          // but must not replace operator config or mark the stock update applied.
          if (archivedByReconciler) {
            const reactivated = await tx
              .update(environments)
              .set({
                status: "active",
                metadata: withoutManagedEnvironmentArchiveToken(row.metadata),
                updatedAt: new Date(),
              })
              .where(and(eq(environments.id, row.id), eq(environments.status, "archived")))
              .returning()
              .then((rows) => rows[0] ?? null);
            if (!reactivated) {
              throw new Error("Managed sandbox environment changed during reactivation");
            }
            row = reactivated;
            providerReactivated = true;

            for (const binding of matchingBindings) {
              const reactivatedDefaults = {
                ...managedEnvironmentBaselineDefaults(binding.defaultsJson),
                status: "active",
              };
              const reactivatedHash = stockHash(reactivatedDefaults);
              await tx
                .update(builtInManagedResources)
                .set({
                  stockHash: reactivatedHash,
                  defaultsJson: reactivatedDefaults,
                  updatedAt: new Date(),
                })
                .where(and(
                  eq(builtInManagedResources.id, binding.id),
                  eq(builtInManagedResources.resourceId, row.id),
                ));
              if (binding.id === baseline?.id) {
                baselineDefaults = reactivatedDefaults;
                baselineHash = reactivatedHash;
              }
            }
          }
          await writeBindings(
            row.id,
            baseline?.stockVersion ?? input.stockVersion ?? MANAGED_ENVIRONMENT_STOCK_VERSION,
            baselineHash,
            baselineDefaults,
            false,
          );
          return {
            environment: toEnvironment(row),
            action: "skipped",
            stockStatus,
            updateAvailable: true,
            stockHash: latestStockHash,
          };
        }

        if (stockStatus === "stock_current") {
          const hasStaleBinding = matchingBindings.some(
            (binding) => binding.stockHash !== latestStockHash,
          );
          // Another company's pass may already have installed this stock.
          await refreshAttachedBindings(
            row.id,
            input.stockVersion ?? MANAGED_ENVIRONMENT_STOCK_VERSION,
            latestStockHash,
            desiredStock,
            true,
          );
          await writeBindings(
            row.id,
            input.stockVersion ?? MANAGED_ENVIRONMENT_STOCK_VERSION,
            latestStockHash,
            desiredStock,
            hasStaleBinding,
          );
          return {
            environment: toEnvironment(row),
            action: "unchanged",
            stockStatus,
            updateAvailable: false,
            stockHash: latestStockHash,
          };
        }

        const updated = await tx
          .update(environments)
          .set({
            name: desiredName,
            description: input.description ?? null,
            config: desiredConfig,
            metadata: withoutManagedEnvironmentArchiveToken(
              mergeManagedEnvironmentMetadata(row.metadata, desiredMetadata, keys),
            ),
            status: "active",
            updatedAt: row.status === "active" && stockHash(row.config) === stockHash(desiredConfig)
              ? row.updatedAt
              : new Date(),
          })
          .where(eq(environments.id, row.id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) throw new Error("Managed sandbox environment changed during reconciliation");
        await refreshAttachedBindings(
          updated.id,
          input.stockVersion ?? MANAGED_ENVIRONMENT_STOCK_VERSION,
          latestStockHash,
          desiredStock,
        );
        await writeBindings(
          updated.id,
          input.stockVersion ?? MANAGED_ENVIRONMENT_STOCK_VERSION,
          latestStockHash,
          desiredStock,
          true,
        );
        return {
          environment: toEnvironment(updated),
          action: "updated",
          stockStatus,
          updateAvailable: false,
          stockHash: latestStockHash,
        };
      },
    );
    if (reconciliation.action !== "unchanged" || trackingInitialized) {
      const action = reconciliation.action === "added"
        ? "environment.managed_stock_added"
        : reconciliation.action === "updated"
          ? "environment.managed_stock_updated"
          : reconciliation.action === "skipped"
            ? "environment.managed_stock_skipped"
            : "environment.managed_stock_tracking_initialized";
      await Promise.all(activityCompanyIds.map((companyId) => logActivity(db, {
        companyId,
        actorType: "system",
        actorId: "managed-environment-reconciler",
        action,
        entityType: "environment",
        entityId: reconciliation.environment.id,
        details: {
          provider: input.provider,
          reconciliationAction: reconciliation.action,
          stockStatus: reconciliation.stockStatus,
          updateAvailable: reconciliation.updateAvailable,
          stockHash: reconciliation.stockHash,
          providerReactivated,
        },
      })));
    }
    return reconciliation;
  };

  /**
   * Archive the Paperclip-managed sandbox row when its provider became
   * unavailable (plugin missing, not ready, or its worker not running), so
   * run scheduling stops selecting an environment whose lease acquisition
   * cannot succeed (`resolveEnvironment` rejects non-active rows).
   *
   * Scoped to the row provisioned for the SAME provider: a row that a
   * provider switch left on a different provider is not touched (the ensure
   * path adopts it once the new provider is healthy). Reactivation is
   * automatic — the next successful `ensureManagedSandboxEnvironment` stamps
   * the row `active` again.
   *
   * Returns the archived environment, or null when there is no active
   * managed row for this provider.
   */
  const archiveManagedSandboxEnvironment = async (
    input: { provider: string; companyId?: string },
  ): Promise<Environment | null> => {
    let activityCompanyIds: string[] = [];
    const archived = await db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(environments)
        .where(eq(environments.driver, "sandbox"))
        .for("update")
        .then(
          (rows) => rows.find(
            (row) => (row.metadata as Record<string, unknown> | null)?.managedByPaperclip === true,
          ) ?? null,
        );
      if (!existing || existing.status !== "active") return null;
      const rowProvider = (existing.metadata as Record<string, unknown> | null)
        ?.managedSandboxProvider;
      if (rowProvider !== input.provider) return null;

      const companyIds = input.companyId
        ? [input.companyId]
        : await tx.select({ id: companies.id }).from(companies).then((rows) => rows.map((row) => row.id));
      activityCompanyIds = companyIds;
      const bindings = companyIds.length > 0
        ? await tx
          .select()
          .from(builtInManagedResources)
          .where(and(
            inArray(builtInManagedResources.companyId, companyIds),
            eq(builtInManagedResources.bundleKey, MANAGED_ENVIRONMENT_BUNDLE_KEY),
            eq(builtInManagedResources.resourceKind, MANAGED_ENVIRONMENT_RESOURCE_KIND),
            eq(builtInManagedResources.resourceKey, MANAGED_ENVIRONMENT_RESOURCE_KEY),
            eq(builtInManagedResources.resourceId, existing.id),
          ))
        : [];
      const archiveToken = randomUUID();
      const archivedMetadata = {
        ...(existing.metadata ?? {}),
        [MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY]: archiveToken,
      };
      const archived = await tx
        .update(environments)
        .set({
          status: "archived",
          metadata: archivedMetadata,
          updatedAt: new Date(),
        })
        .where(and(eq(environments.id, existing.id), eq(environments.status, "active")))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!archived) return null;

      // Archival is a Paperclip-owned availability transition. Record only
      // that status change in each installed baseline. Deriving the new hash
      // from defaultsJson keeps operator-modified row fields out of stock.
      for (const binding of bindings) {
        const archivedStock = {
          ...managedEnvironmentBaselineDefaults(binding.defaultsJson),
          status: "archived",
        };
        await tx
          .update(builtInManagedResources)
          .set({
            stockHash: stockHash(archivedStock),
            defaultsJson: {
              ...archivedStock,
              [MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_DEFAULTS_KEY]: archiveToken,
            },
            updatedAt: new Date(),
          })
          .where(and(
            eq(builtInManagedResources.id, binding.id),
            eq(builtInManagedResources.resourceId, existing.id),
          ));
      }
      return toEnvironment(archived);
    });
    if (archived) {
      await Promise.all(activityCompanyIds.map((companyId) => logActivity(db, {
        companyId,
        actorType: "system",
        actorId: "managed-environment-reconciler",
        action: "environment.managed_provider_unavailable_archived",
        entityType: "environment",
        entityId: archived.id,
        details: { provider: input.provider },
      })));
    }
    return archived;
  };

  return {
    recordSandboxPlatformProbe: async (input: {
      environmentId: string;
      companyId: string;
      config: Record<string, unknown>;
      proof: Record<string, unknown> | null;
    }): Promise<boolean> => {
      const existing = sql`coalesce(${environments.metadata}->${SANDBOX_PLATFORM_PROBE_METADATA_KEY}, '{}'::jsonb)`;
      const previous = sql`${existing}->${input.companyId}`;
      const probes = input.proof === null
        ? sql`case when ${previous}->>'v' = '2'
          then jsonb_set(${existing}, ARRAY[${input.companyId}]::text[], ${previous} || '{"invalidated":true}'::jsonb, true)
          else ${existing} - ${input.companyId} end`
        : sql`${existing} || ${JSON.stringify({ [input.companyId]: input.proof })}::jsonb`;
      const rows = await db.update(environments).set({
        metadata: sql`jsonb_set(coalesce(${environments.metadata}, '{}'::jsonb), ARRAY[${SANDBOX_PLATFORM_PROBE_METADATA_KEY}]::text[], ${probes}, true)`,
      }).where(and(eq(environments.id, input.environmentId), eq(environments.driver, "sandbox"), eq(environments.config, input.config))).returning({ id: environments.id });
      return rows.length > 0;
    },
    list: async (
      companyIdOrFilters?: string | EnvironmentListFilters,
      maybeFilters?: EnvironmentListFilters,
    ): Promise<Environment[]> => {
      const filters = resolveListFilters(companyIdOrFilters, maybeFilters);
      const conditions = [];
      if (filters.status) conditions.push(eq(environments.status, filters.status));
      if (filters.driver) conditions.push(eq(environments.driver, filters.driver));
      const rows = await db
        .select()
        .from(environments)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(environments.updatedAt), desc(environments.createdAt));
      return rows.map(toEnvironment);
    },

    getById: async (id: string): Promise<Environment | null> => {
      const row = await db.select().from(environments).where(eq(environments.id, id)).then((rows) => rows[0] ?? null);
      return row ? toEnvironment(row) : null;
    },

    listAccessMembers: async (companyId: string, environmentId: string) => {
      return db
        .select()
        .from(environmentAccessMembers)
        .where(
          and(
            eq(environmentAccessMembers.companyId, companyId),
            eq(environmentAccessMembers.environmentId, environmentId),
          ),
        )
        .orderBy(asc(environmentAccessMembers.createdAt));
    },

    addAccessMember: async (
      companyId: string,
      environmentId: string,
      input: {
        subjectType: "user" | "agent" | "team";
        subjectId: string;
        createdByUserId?: string | null;
      },
    ) => {
      const [envRow] = await db
        .select({ id: environments.id })
        .from(environments)
        .where(eq(environments.id, environmentId))
        .limit(1);
      if (!envRow) throw notFound("Environment not found");

      if (input.subjectType === "team") {
        const [teamRow] = await db
          .select({ id: teams.id })
          .from(teams)
          .where(
            and(
              eq(teams.companyId, companyId),
              eq(teams.id, input.subjectId),
              isNull(teams.archivedAt),
            ),
          )
          .limit(1);
        if (!teamRow) throw unprocessable("Team not found or archived in company");
      } else if (input.subjectType === "agent") {
        const [agentRow] = await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), eq(agents.id, input.subjectId)))
          .limit(1);
        if (!agentRow) throw unprocessable("Agent not found in company");
      } else if (!input.subjectId.trim()) {
        throw unprocessable("subjectId is required");
      }

      const [inserted] = await db
        .insert(environmentAccessMembers)
        .values({
          companyId,
          environmentId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          createdByUserId: input.createdByUserId ?? null,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted) return inserted;
      const [existing] = await db
        .select()
        .from(environmentAccessMembers)
        .where(
          and(
            eq(environmentAccessMembers.companyId, companyId),
            eq(environmentAccessMembers.environmentId, environmentId),
            eq(environmentAccessMembers.subjectType, input.subjectType),
            eq(environmentAccessMembers.subjectId, input.subjectId),
          ),
        )
        .limit(1);
      return existing!;
    },

    removeAccessMember: async (
      companyId: string,
      environmentId: string,
      memberIdOrSubject:
        | string
        | { subjectType: "user" | "agent" | "team"; subjectId: string },
    ) => {
      const whereClause =
        typeof memberIdOrSubject === "string"
          ? and(
              eq(environmentAccessMembers.companyId, companyId),
              eq(environmentAccessMembers.environmentId, environmentId),
              eq(environmentAccessMembers.id, memberIdOrSubject),
            )
          : and(
              eq(environmentAccessMembers.companyId, companyId),
              eq(environmentAccessMembers.environmentId, environmentId),
              eq(environmentAccessMembers.subjectType, memberIdOrSubject.subjectType),
              eq(environmentAccessMembers.subjectId, memberIdOrSubject.subjectId),
            );
      const [deleted] = await db
        .delete(environmentAccessMembers)
        .where(whereClause)
        .returning();
      return deleted ?? null;
    },

    canActorAccessEnvironment: async (
      companyId: string,
      environmentId: string,
      actor: {
        userId?: string | null;
        agentId?: string | null;
        responsibleUserId?: string | null;
      },
    ): Promise<boolean> => {
      const members = await db
        .select({
          subjectType: environmentAccessMembers.subjectType,
          subjectId: environmentAccessMembers.subjectId,
        })
        .from(environmentAccessMembers)
        .where(
          and(
            eq(environmentAccessMembers.companyId, companyId),
            eq(environmentAccessMembers.environmentId, environmentId),
          ),
        );
      // Default open when an environment has zero rows in environment_access_members.
      if (members.length === 0) return true;

      const hasTeamMember = members.some((m) => m.subjectType === "team");
      const principalMatches = async (subjectType: "user" | "agent", subjectId: string): Promise<boolean> => {
        if (members.some((m) => m.subjectType === subjectType && m.subjectId === subjectId)) {
          return true;
        }
        if (!hasTeamMember) return false;
        const teamIds = await getActorTeamIds(db, companyId, subjectType, subjectId);
        return members.some((m) => m.subjectType === "team" && teamIds.includes(m.subjectId));
      };

      // Respect agent ∩ responsibleUser intersection when an agent launches/uses an environment.
      if (actor.agentId) {
        if (!(await principalMatches("agent", actor.agentId))) return false;
        if (actor.responsibleUserId) {
          if (!(await principalMatches("user", actor.responsibleUserId))) return false;
        }
        return true;
      }
      if (actor.userId) {
        return principalMatches("user", actor.userId);
      }
      return false;
    },

    assertActorAccess: async (
      companyId: string,
      environmentId: string,
      actor: {
        userId?: string | null;
        agentId?: string | null;
        responsibleUserId?: string | null;
      },
    ): Promise<void> => {
      const members = await db
        .select({
          subjectType: environmentAccessMembers.subjectType,
          subjectId: environmentAccessMembers.subjectId,
        })
        .from(environmentAccessMembers)
        .where(
          and(
            eq(environmentAccessMembers.companyId, companyId),
            eq(environmentAccessMembers.environmentId, environmentId),
          ),
        );
      if (members.length === 0) return;

      const hasTeamMember = members.some((m) => m.subjectType === "team");
      const principalMatches = async (subjectType: "user" | "agent", subjectId: string): Promise<boolean> => {
        if (members.some((m) => m.subjectType === subjectType && m.subjectId === subjectId)) {
          return true;
        }
        if (!hasTeamMember) return false;
        const teamIds = await getActorTeamIds(db, companyId, subjectType, subjectId);
        return members.some((m) => m.subjectType === "team" && teamIds.includes(m.subjectId));
      };

      let allowed = false;
      if (actor.agentId) {
        allowed = await principalMatches("agent", actor.agentId);
        if (allowed && actor.responsibleUserId) {
          allowed = await principalMatches("user", actor.responsibleUserId);
        }
      } else if (actor.userId) {
        allowed = await principalMatches("user", actor.userId);
      }
      if (!allowed) {
        throw forbidden("Actor does not have access to this execution environment", {
          code: "environment_access_denied",
        });
      }
    },

    filterAccessibleEnvironments: async (
      companyId: string,
      items: Environment[],
      actor: {
        userId?: string | null;
        agentId?: string | null;
        responsibleUserId?: string | null;
      },
    ): Promise<Environment[]> => {
      if (items.length === 0) return [];
      const envIds = items.map((item) => item.id);
      const allMembers = await db
        .select({
          environmentId: environmentAccessMembers.environmentId,
          subjectType: environmentAccessMembers.subjectType,
          subjectId: environmentAccessMembers.subjectId,
        })
        .from(environmentAccessMembers)
        .where(
          and(
            eq(environmentAccessMembers.companyId, companyId),
            inArray(environmentAccessMembers.environmentId, envIds),
          ),
        );
      if (allMembers.length === 0) return items;

      const membersByEnv = new Map<string, Array<{ subjectType: string; subjectId: string }>>();
      let anyTeam = false;
      for (const m of allMembers) {
        if (m.subjectType === "team") anyTeam = true;
        const bucket = membersByEnv.get(m.environmentId);
        if (bucket) bucket.push(m);
        else membersByEnv.set(m.environmentId, [m]);
      }

      const [agentTeamIds, userTeamIds] = await Promise.all([
        anyTeam && actor.agentId ? getActorTeamIds(db, companyId, "agent", actor.agentId) : Promise.resolve<string[]>([]),
        anyTeam && (actor.responsibleUserId ?? actor.userId)
          ? getActorTeamIds(db, companyId, "user", (actor.responsibleUserId ?? actor.userId)!)
          : Promise.resolve<string[]>([]),
      ]);

      const matches = (
        envMembers: Array<{ subjectType: string; subjectId: string }>,
        subjectType: "user" | "agent",
        subjectId: string,
        teamIds: readonly string[],
      ) =>
        envMembers.some(
          (m) =>
            (m.subjectType === subjectType && m.subjectId === subjectId) ||
            (m.subjectType === "team" && teamIds.includes(m.subjectId)),
        );

      return items.filter((item) => {
        const envMembers = membersByEnv.get(item.id);
        if (!envMembers || envMembers.length === 0) return true;
        if (actor.agentId) {
          if (!matches(envMembers, "agent", actor.agentId, agentTeamIds)) return false;
          if (actor.responsibleUserId) {
            return matches(envMembers, "user", actor.responsibleUserId, userTeamIds);
          }
          return true;
        }
        if (actor.userId) {
          return matches(envMembers, "user", actor.userId, userTeamIds);
        }
        return false;
      });
    },

    /**
     * List the companies that own an environment through a built-in managed
     * resource binding. A managed sandbox row binds to each company that the
     * instance provisions it for. An operator-created environment has no
     * binding, so this returns an empty list. The caller treats an empty list
     * as an instance-global environment with no company owner.
     */
    listBoundCompanyIds: async (environmentId: string): Promise<string[]> => {
      const rows = await db
        .select({ companyId: builtInManagedResources.companyId })
        .from(builtInManagedResources)
        .where(
          and(
            eq(builtInManagedResources.resourceKind, MANAGED_ENVIRONMENT_RESOURCE_KIND),
            eq(builtInManagedResources.resourceId, environmentId),
          ),
        );
      return Array.from(new Set(rows.map((row) => row.companyId)));
    },

    getLeaseById: async (id: string): Promise<EnvironmentLease | null> => {
      if (!id.trim()) return null;
      const row = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, id))
        .then((rows) => rows[0] ?? null);
      return row ? toEnvironmentLease(row) : null;
    },

    /**
     * Idempotently ensure THE local-driver environment row; the partial
     * unique index `environments_local_driver_idx` enforces at most one per
     * instance.
     *
     * On a cloud-managed instance an existing row is additionally ADOPTED —
     * stamped `managedByPaperclip: true` (other metadata preserved) — so the
     * single local slot is platform-owned there by construction, mirroring
     * `ensureManagedSandboxEnvironment`'s adoption of the sandbox slot. This
     * is what lets the environment-routes write floor treat a local row's
     * platform markers as live state rather than a stale leftover: every
     * caller (company creation, the heartbeat, run orchestration) converges
     * the marker. Self-hosted instances keep the historical behavior:
     * an existing row is returned untouched.
     */
    ensureLocalEnvironment: async (_companyId?: string): Promise<Environment> => {
      const existingFirst = await db
        .select()
        .from(environments)
        .where(eq(environments.driver, "local"))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (existingFirst) {
        const existingMetadata = (existingFirst.metadata ?? {}) as Record<string, unknown>;
        if (!isCloudManagedInstance() || existingMetadata.managedByPaperclip === true) {
          return toEnvironment(existingFirst);
        }
        const adopted = await db
          .update(environments)
          .set({
            metadata: { ...existingMetadata, managedByPaperclip: true },
            updatedAt: new Date(),
          })
          .where(eq(environments.id, existingFirst.id))
          .returning()
          .then((rows) => rows[0] ?? existingFirst);
        return toEnvironment(adopted);
      }

      const now = new Date();
      const insert = () =>
        db
          .insert(environments)
          .values({
            name: DEFAULT_LOCAL_ENVIRONMENT_NAME,
            description: DEFAULT_LOCAL_ENVIRONMENT_DESCRIPTION,
            driver: "local",
            status: "active",
            config: {},
            envVars: {},
            metadata: {
              managedByPaperclip: true,
              defaultForInstance: true,
            },
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({
            target: [environments.driver],
            where: sql`${environments.driver} = 'local'`,
          })
          .returning()
          .then((rows) => rows[0] ?? null);
      const row = await insert().catch((error: unknown) => {
        if (hasConstraintName(error, "environments_name_idx")) {
          return null;
        }
        throw error;
      });
      if (row) return toEnvironment(row);

      const existing = await db
        .select()
        .from(environments)
        .where(eq(environments.driver, "local"))
        .then((rows) => rows[0] ?? null);
      if (!existing) {
        throw new Error("Failed to ensure local environment");
      }
      const existingMetadata = (existing.metadata ?? {}) as Record<string, unknown>;
      if (isCloudManagedInstance() && existingMetadata.managedByPaperclip !== true) {
        const adopted = await db
          .update(environments)
          .set({
            metadata: { ...existingMetadata, managedByPaperclip: true },
            updatedAt: new Date(),
          })
          .where(eq(environments.id, existing.id))
          .returning()
          .then((rows) => rows[0] ?? existing);
        return toEnvironment(adopted);
      }
      return toEnvironment(existing);
    },

    ensureManagedSandboxEnvironment,

    archiveManagedSandboxEnvironment,

    /**
     * Ensure the instance-level row of one managed-config plugin entry,
     * validating its driver config through the plugin environment validator.
     * Adopts an unmarked row for the same plugin and driver (see
     * `managed-plugin-environments.ts`).
     */
    ensureManagedPluginEnvironment: async (
      input: ManagedPluginEnvironmentInput,
    ): Promise<{ environment: Environment; action: ManagedPluginEnvironmentReconcileAction }> => {
      const result = await ensureManagedPluginEnvironmentRow(db, input);
      return { environment: toEnvironment(result.row), action: result.action };
    },

    /** Archive the active row of a managed plugin entry whose plugin is not running. */
    archiveManagedPluginEnvironment: async (
      input: { pluginKey: string; driverKey: string },
    ): Promise<Environment | null> => {
      const row = await archiveManagedPluginEnvironmentRow(db, input);
      return row ? toEnvironment(row) : null;
    },

    /** The marked row of a managed plugin entry, archived or not. */
    findManagedPluginEnvironment: async (
      input: { pluginKey: string; driverKey: string },
    ): Promise<Environment | null> => {
      const row = await findManagedPluginEnvironmentRow(db, input);
      return row ? toEnvironment(row) : null;
    },

    /**
     * Idempotently ensure a managed Kubernetes sandbox environment exists for
     * an instance, configured from instance/operator-supplied config. A thin
     * wrapper over `ensureManagedSandboxEnvironment` that pins the provider to
     * "kubernetes" and stamps the legacy marker `findKubernetesEnvironment`
     * keys on. On subsequent calls stock-controlled config advances in place;
     * operator modifications remain untouched for explicit review unless
     * `options.applyOverOperatorEdits` declares the supplied config
     * authoritative (see `ManagedSandboxEnvironmentInput`).
     */
    ensureKubernetesEnvironment: async (
      companyIdOrConfig: string | KubernetesEnvironmentConfigInput,
      maybeConfig?: KubernetesEnvironmentConfigInput,
      options?: { applyOverOperatorEdits?: boolean },
    ): Promise<Environment> => {
      const config = resolveKubernetesConfig(companyIdOrConfig, maybeConfig);
      return ensureManagedSandboxEnvironment({
        companyId: typeof companyIdOrConfig === "string" ? companyIdOrConfig : undefined,
        name: DEFAULT_KUBERNETES_ENVIRONMENT_NAME,
        description: DEFAULT_KUBERNETES_ENVIRONMENT_DESCRIPTION,
        provider: KUBERNETES_PROVIDER_KEY,
        config,
        extraMetadata: { [KUBERNETES_MANAGED_MARKER]: true },
        applyOverOperatorEdits: options?.applyOverOperatorEdits === true,
      }).then((result) => result.environment);
    },

    /**
     * Find the active managed Kubernetes sandbox environment, if one
     * exists. Read-only counterpart to `ensureKubernetesEnvironment` used by the
     * per-run execution guard (which must not silently create config-less envs).
     */
    findKubernetesEnvironment: async (_companyId?: string): Promise<Environment | null> => {
      const rows = await db
        .select()
        .from(environments)
        .where(
          and(
            eq(environments.driver, "sandbox"),
            eq(environments.status, "active"),
          ),
        )
        .orderBy(desc(environments.updatedAt));
      const match = rows.find(
        (row) =>
          (row.metadata as Record<string, unknown> | null)?.[KUBERNETES_MANAGED_MARKER] === true,
      );
      return match ? toEnvironment(match) : null;
    },

    /**
     * Find the platform-managed sandbox environment (the single
     * `managedByPaperclip`-marked slot row), if one exists. Read-only
     * counterpart to `ensureManagedSandboxEnvironment`. The default
     * (active-only) form serves the managed-sandbox-only run guard — which
     * must fail closed rather than create a config-less environment when
     * the slot is empty or archived (the provisioner archives it while its
     * provider plugin is down). `includeArchived` serves reconciliation
     * cleanup, which must find the row even after the provisioner archived
     * it.
     */
    findManagedSandboxEnvironment: async (
      _companyId?: string,
      options?: { includeArchived?: boolean },
    ): Promise<Environment | null> => {
      const rows = await db
        .select()
        .from(environments)
        .where(
          options?.includeArchived === true
            ? eq(environments.driver, "sandbox")
            : and(
                eq(environments.driver, "sandbox"),
                eq(environments.status, "active"),
              ),
        )
        .orderBy(desc(environments.updatedAt));
      const match = rows.find(
        (row) => (row.metadata as Record<string, unknown> | null)?.managedByPaperclip === true,
      );
      return match ? toEnvironment(match) : null;
    },

    /**
     * Find the active platform-managed execution environment for managed-only
     * fallback resolution when no non-local default environment is set.
     * Prefers active platform-managed `plugin` environments (honoring any
     * declared `instanceDefault` spec in `PAPERCLIP_MANAGED_CONFIG` and
     * non-`(Legacy)` names) before falling back to the legacy `sandbox` slot.
     */
    findManagedExecutionEnvironment: async (
      companyId?: string,
    ): Promise<Environment | null> => {
      const rows = await db
        .select()
        .from(environments)
        .where(
          and(
            inArray(environments.driver, ["plugin", "sandbox"]),
            eq(environments.status, "active"),
            sql`${environments.metadata} -> 'managedByPaperclip' = 'true'::jsonb`,
          ),
        )
        .orderBy(desc(environments.updatedAt));
      if (rows.length === 0) return null;
      const mapped = rows.map(toEnvironment);
      const bindings = companyId
        ? await db
          .select({
            environmentId: builtInManagedResources.resourceId,
            companyId: builtInManagedResources.companyId,
          })
          .from(builtInManagedResources)
          .where(
            and(
              eq(builtInManagedResources.resourceKind, MANAGED_ENVIRONMENT_RESOURCE_KIND),
              inUuidArray(builtInManagedResources.resourceId, mapped.map((row) => row.id)),
            ),
          )
        : undefined;
      return (
        selectManagedExecutionEnvironment(mapped, {
          companyId,
          bindings,
          pluginSpecs: getManagedInstanceConfig()?.pluginEnvironments,
        }) ?? null
      );
    },

    create: async (
      companyIdOrInput: string | CreateEnvironment,
      maybeInput?: CreateEnvironment,
      options?: { db?: EnvironmentWriteDb },
    ): Promise<Environment> => {
      const input = resolveCreateInput(companyIdOrInput, maybeInput);
      const now = new Date();
      const row = await (options?.db ?? db)
        .insert(environments)
        .values({
          name: input.name,
          description: input.description ?? null,
          driver: input.driver,
          status: input.status ?? "active",
          config: input.config ?? {},
          envVars: (input as CreateEnvironment & { envVars?: Record<string, unknown> }).envVars ?? {},
          metadata: input.metadata ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0] ?? null)
        .catch((error) => {
          if (hasConstraintName(error, "environments_name_idx")) {
            throw conflict(`An environment named "${input.name}" already exists for this instance.`);
          }
          if (hasConstraintName(error, "environments_local_driver_idx")) {
            throw conflict("A local environment already exists for this instance.");
          }
          throw error;
        });
      if (!row) {
        throw new Error("Failed to create environment");
      }
      return toEnvironment(row);
    },

    update: async (
      id: string,
      patch: UpdateEnvironment,
      options?: { db?: EnvironmentWriteDb },
    ): Promise<Environment | null> => {
      const writeDb = options?.db ?? db;
      const values: Partial<typeof environments.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (patch.name !== undefined) values.name = patch.name;
      if (patch.description !== undefined) values.description = patch.description ?? null;
      if (patch.driver !== undefined) values.driver = patch.driver;
      if (patch.status !== undefined) values.status = patch.status;
      if (patch.config !== undefined) values.config = patch.config;
      if ("envVars" in patch && patch.envVars !== undefined) {
        values.envVars = (patch.envVars ?? {}) as Record<string, unknown>;
      }
      const changesTarget = patch.config !== undefined || patch.driver !== undefined;
      let metadataUpdate: SQL | undefined;
      if (patch.metadata !== undefined) {
        const userMetadata = withoutManagedEnvironmentArchiveToken(patch.metadata ?? null);
        if (userMetadata) delete userMetadata[SANDBOX_PLATFORM_PROBE_METADATA_KEY];
        if (changesTarget) {
          const replacement = userMetadata === null ? sql`null::jsonb` : sql`${JSON.stringify(userMetadata)}::jsonb`;
          metadataUpdate = preserveInvalidatedSnapshotProofs(replacement);
        } else {
          const replacement = userMetadata === null ? sql`null::jsonb` : sql`${JSON.stringify(userMetadata)}::jsonb`;
          metadataUpdate = sql`case when ${environments.metadata} ? ${SANDBOX_PLATFORM_PROBE_METADATA_KEY}
            then coalesce(${replacement}, '{}'::jsonb) || jsonb_build_object(
              ${SANDBOX_PLATFORM_PROBE_METADATA_KEY}::text, ${environments.metadata}->${SANDBOX_PLATFORM_PROBE_METADATA_KEY})
            else ${replacement} end`;
        }
      } else if (changesTarget || patch.status !== undefined) {
        metadataUpdate = sql`${environments.metadata} - ${MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY}`;
        if (changesTarget) metadataUpdate = preserveInvalidatedSnapshotProofs(sql`${metadataUpdate} - ${SANDBOX_PLATFORM_PROBE_METADATA_KEY}`);
      }

      const row = await writeDb
        .update(environments)
        .set({ ...values, ...(metadataUpdate ? { metadata: metadataUpdate } : {}) })
        .where(eq(environments.id, id))
        .returning()
        .then((rows) => rows[0] ?? null)
        .catch((error) => {
          if (hasConstraintName(error, "environments_name_idx")) {
            throw conflict(`An environment named "${patch.name}" already exists for this instance.`);
          }
          if (hasConstraintName(error, "environments_local_driver_idx")) {
            throw conflict("A local environment already exists for this instance.");
          }
          throw error;
        });
      return row ? toEnvironment(row) : null;
    },

    remove: async (id: string): Promise<Environment | null> => {
      const row = await db
        .delete(environments)
        .where(eq(environments.id, id))
        .returning()
        .then((rows) => rows[0] ?? null);
      return row ? toEnvironment(row) : null;
    },

    removeIfDeletable: async (id: string): Promise<Environment | null> => {
      const row = await db
        .delete(environments)
        .where(
          and(
            eq(environments.id, id),
            ne(environments.driver, "local"),
            sql`not exists (
              select 1 from ${instanceSettings}
              where ${instanceSettings.defaultEnvironmentId} = ${environments.id}
            )`,
            // A `pending_cleanup` lease is the durable teardown reference for an
            // orphan sandbox. The environment foreign key uses
            // `on delete set null`, so a delete keeps the lease row but drops its
            // environment reference. This predicate refuses the delete while such
            // a lease exists, so the operator resolves the cleanup first and the
            // lease keeps its environment link. It runs in the same statement as
            // the delete, so it also closes the check-to-delete race.
            sql`not exists (
              select 1 from ${environmentLeases}
              where ${environmentLeases.environmentId} = ${environments.id}
                and ${environmentLeases.status} = 'pending_cleanup'
            )`,
            // A reusable lease keeps a provider sandbox after a run releases
            // it, including when the run failed but release succeeded.
            // Deleting the environment would set its reference to
            // null, and both the normal release path and scoped reusable cleanup
            // require that environment context. Refuse the delete atomically
            // until the owning issue/workspace destroys the reusable sandbox.
            sql`not exists (
              select 1 from ${environmentLeases}
              where ${environmentLeases.environmentId} = ${environments.id}
                and ${inArray(environmentLeases.leasePolicy, [...KEPT_SANDBOX_LEASE_POLICIES])}
                and ${environmentLeases.status} in ('active', 'released', 'retained', 'failed')
            )`,
          ),
        )
        .returning()
        .then((rows) => rows[0] ?? null);
      return row ? toEnvironment(row) : null;
    },

    /**
     * Return true when the environment has one or more leases in the terminal
     * `pending_cleanup` state. Each such lease is the only durable provider
     * reference for an orphan sandbox that a teardown retry must destroy. The
     * delete guard and the provider-change guard call this to protect that
     * reference.
     */
    hasUnresolvedPendingCleanupLeases: async (environmentId: string): Promise<boolean> => {
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.environmentId, environmentId),
            eq(environmentLeases.status, "pending_cleanup"),
          ),
        );
      return countFromRows(rows) > 0;
    },

    getDeleteBlastRadius: async (id: string): Promise<EnvironmentDeleteBlastRadius | null> => {
      const environment = await db
        .select({
          id: environments.id,
          driver: environments.driver,
        })
        .from(environments)
        .where(eq(environments.id, id))
        .then((rows) => rows[0] ?? null);
      if (!environment) return null;

      const [
        instanceDefaultRows,
        agentDefaultRows,
        executionWorkspaceRows,
        issueRows,
        projectRows,
        secretBindingRows,
        activeLeaseRows,
        pendingCleanupLeaseRows,
        reusableSandboxLeaseRows,
        activeSetupRows,
      ] = await Promise.all([
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(instanceSettings)
          .where(eq(instanceSettings.defaultEnvironmentId, id)),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(agents)
          .where(eq(agents.defaultEnvironmentId, id)),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(executionWorkspaces)
          .where(sql`${executionWorkspaces.metadata} -> 'config' ->> 'environmentId' = ${id}`),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(issues)
          .where(sql`${issues.executionWorkspaceSettings} ->> 'environmentId' = ${id}`),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(projects)
          .where(sql`${projects.executionWorkspacePolicy} ->> 'environmentId' = ${id}`),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(companySecretBindings)
          .where(
            and(
              eq(companySecretBindings.targetType, "environment"),
              eq(companySecretBindings.targetId, id),
            ),
          ),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(environmentLeases)
          .where(
            and(
              eq(environmentLeases.environmentId, id),
              eq(environmentLeases.status, "active"),
            ),
          ),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(environmentLeases)
          .where(
            and(
              eq(environmentLeases.environmentId, id),
              eq(environmentLeases.status, "pending_cleanup"),
            ),
          ),
        db
          .select({
            leaseId: environmentLeases.id,
            leasePolicy: environmentLeases.leasePolicy,
            executionWorkspaceId: environmentLeases.executionWorkspaceId,
            executionWorkspaceName: executionWorkspaces.name,
            issueId: environmentLeases.issueId,
            issueIdentifier: issues.identifier,
            issueTitle: issues.title,
          })
          .from(environmentLeases)
          .leftJoin(executionWorkspaces, eq(environmentLeases.executionWorkspaceId, executionWorkspaces.id))
          .leftJoin(issues, eq(environmentLeases.issueId, issues.id))
          .where(
            and(
              eq(environmentLeases.environmentId, id),
              inArray(environmentLeases.leasePolicy, [...KEPT_SANDBOX_LEASE_POLICIES]),
              inArray(environmentLeases.status, ["active", "released", "retained", "failed"]),
            ),
          ),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(environmentCustomImageSetupSessions)
          .where(
            and(
              eq(environmentCustomImageSetupSessions.environmentId, id),
              inArray(environmentCustomImageSetupSessions.status, [...ACTIVE_CUSTOM_IMAGE_SETUP_STATUSES]),
            ),
          ),
      ]);

      const isManagedLocal = environment.driver === "local";
      const isInstanceDefault = countFromRows(instanceDefaultRows) > 0;
      const pendingCleanupLeaseCount = countFromRows(pendingCleanupLeaseRows);
      const reusableSandboxLeaseHolders = reusableSandboxLeaseRows.map((row) => ({
        leaseId: row.leaseId,
        leasePolicy: row.leasePolicy,
        executionWorkspaceId: row.executionWorkspaceId,
        executionWorkspaceName: row.executionWorkspaceName,
        issueId: row.issueId,
        issueIdentifier: row.issueIdentifier,
        issueTitle: row.issueTitle,
      }));
      const reusableSandboxLeaseCount = reusableSandboxLeaseHolders.length;
      const deleteBlockedReasons: EnvironmentDeleteBlockedReason[] = [];
      if (isManagedLocal) deleteBlockedReasons.push("managed_local");
      if (isInstanceDefault) deleteBlockedReasons.push("instance_default");
      // A `pending_cleanup` lease is the durable teardown reference for an orphan
      // sandbox. The environment foreign key uses `on delete set null`, so a
      // delete keeps the lease but drops its environment reference. Block the
      // delete until the sweep resolves the lease, so the operator resolves the
      // cleanup first and the lease keeps its environment link.
      if (pendingCleanupLeaseCount > 0) deleteBlockedReasons.push("pending_sandbox_cleanup");
      if (reusableSandboxLeaseCount > 0) deleteBlockedReasons.push("reusable_sandbox_lease");
      const activeLeaseCount = countFromRows(activeLeaseRows);
      const activeCustomImageSetupSessionCount = countFromRows(activeSetupRows);

      return {
        environmentId: id,
        canDelete: deleteBlockedReasons.length === 0,
        deleteBlockedReasons,
        pendingCleanupLeaseCount,
        reusableSandboxLeaseCount,
        reusableSandboxLeaseHolders,
        staticReferences: {
          isManagedLocal,
          isInstanceDefault,
          agentDefaultCount: countFromRows(agentDefaultRows),
          executionWorkspaceSelectionCount: countFromRows(executionWorkspaceRows),
          issueSelectionCount: countFromRows(issueRows),
          projectSelectionCount: countFromRows(projectRows),
          secretBindingCount: countFromRows(secretBindingRows),
        },
        activeRuntimeUse: {
          activeLeaseCount,
          activeCustomImageSetupSessionCount,
          hasActiveRuntimeUse: activeLeaseCount > 0 || activeCustomImageSetupSessionCount > 0,
        },
      };
    },

    listLeases: async (
      environmentId: string,
      filters: {
        status?: string;
        companyId?: string;
        leasePolicy?: string;
        reusableForRunId?: string;
        executionWorkspaceId?: string | null;
        issueId?: string | null;
        agentId?: string;
        excludeKeptAfterReplacement?: boolean;
      } = {},
    ): Promise<EnvironmentLease[]> => {
      const conditions: SQL[] = [eq(environmentLeases.environmentId, environmentId)];
      if (filters.companyId) conditions.push(eq(environmentLeases.companyId, filters.companyId));
      if (filters.status) conditions.push(eq(environmentLeases.status, filters.status));
      if (filters.leasePolicy) conditions.push(eq(environmentLeases.leasePolicy, filters.leasePolicy));
      if (filters.excludeKeptAfterReplacement) {
        conditions.push(reusableSandboxNotKeptAfterReplacementSql());
      }
      if (filters.reusableForRunId) {
        conditions.push(
          or(
            inArray(environmentLeases.status, ["released", "retained"]),
            and(
              eq(environmentLeases.status, "active"),
              eq(environmentLeases.heartbeatRunId, filters.reusableForRunId),
            ),
          )!,
        );
      }
      if (filters.executionWorkspaceId !== undefined) {
        if (filters.executionWorkspaceId !== null) {
          conditions.push(eq(environmentLeases.executionWorkspaceId, filters.executionWorkspaceId));
        } else {
          conditions.push(isNull(environmentLeases.executionWorkspaceId));
          if (filters.issueId) {
            conditions.push(eq(environmentLeases.issueId, filters.issueId));
          }
        }
      }
      if (filters.agentId) {
        conditions.push(sql`${environmentLeases.metadata}->>'agentId' = ${filters.agentId}`);
      }
      const rows = await db
        .select()
        .from(environmentLeases)
        .where(and(...conditions))
        .orderBy(desc(environmentLeases.lastUsedAt), desc(environmentLeases.createdAt));
      return rows.map(toEnvironmentLease);
    },

    acquireLease: async (input: {
      creationOperationId?: string;
      companyId: string;
      environmentId: string;
      executionWorkspaceId?: string | null;
      issueId?: string | null;
      heartbeatRunId?: string | null;
      leasePolicy?: EnvironmentLeasePolicy;
      provider?: string | null;
      providerLeaseId?: string | null;
      expiresAt?: Date | null;
      metadata?: Record<string, unknown> | null;
      /**
       * Atomically retire the previous database ownership record when this
       * acquisition reuses the same provider resource for a new run. The
       * provider resume happens before this write, so a failed transaction
       * leaves the prior retained row recoverable instead of publishing two
       * reusable owners for one sandbox.
       */
      replacesReusableLeaseId?: string | null;
      /**
       * Known `heartbeatRunId` of `replacesReusableLeaseId` from the caller's
       * candidate scan. Allows retiring the predecessor (with its successor
       * handoff pointer) and inserting the replacement lease in a single
       * pipelined write wave while verifying `heartbeatRunId` in the WHERE clause.
       */
      replacesReusableLeasePreviousRunId?: string | null;
      /**
       * Reactivate the exact lease row already owned by this heartbeat run.
       * Native same-run recovery re-enters environment startup after the
       * provider process is interrupted; it must not manufacture a second
       * database owner for the same run and provider resource.
       */
      reusesReusableLeaseId?: string | null;
      /**
       * Re-check the environment company binding inside the lease insert
       * transaction. The login routes set this to close the check-to-lease
       * race: managed reconciliation can bind a sandbox to another company
       * between the route guard and this acquire. When the environment is
       * bound to a company other than `companyId`, the insert throws the 403
       * `environment_company_mismatch` and no lease row is created (fail
       * closed). An unbound (instance-global) environment stays open to every
       * member. All other callers keep the plain, non-transactional insert.
       */
      assertCompanyBinding?: boolean;
    }): Promise<EnvironmentLease> => {
      if (input.creationOperationId) {
        const { creationOperationId, ...leaseInput } = input;
        return attachSandboxCreation(
          db,
          creationOperationId,
          { companyId: input.companyId, environmentId: input.environmentId, heartbeatRunId: input.heartbeatRunId },
          (tx, operation) => {
            let metadata = leaseInput.metadata;
            if (
              metadata &&
              metadata.sandboxProviderPlugin === true &&
              operation.pluginId &&
              metadata.pluginId !== operation.pluginId
            ) {
              const handedOverKey =
                typeof operation.metadata?.pluginKey === "string" && operation.metadata.pluginKey.trim()
                  ? operation.metadata.pluginKey
                  : metadata.pluginKey;
              metadata = {
                ...metadata,
                pluginId: operation.pluginId,
                ...(handedOverKey ? { pluginKey: handedOverKey } : {}),
              };
            }
            return environmentService(tx).acquireLease({
              ...leaseInput,
              metadata,
              assertCompanyBinding: true,
            });
          },
        );
      }
      let normalizedInputMetadata = input.metadata;
      if (
        normalizedInputMetadata &&
        normalizedInputMetadata.sandboxProviderPlugin === true &&
        typeof db.select === "function"
      ) {
        const providerKey =
          typeof input.provider === "string" && input.provider.trim()
            ? input.provider.trim()
            : typeof normalizedInputMetadata.provider === "string"
              ? normalizedInputMetadata.provider.trim()
              : "";
        const alias = Object.values(RETIRED_BUNDLED_PLUGIN_ALIASES).find(
          (entry) =>
            entry.driverKey === providerKey ||
            entry.retiredPluginKey === normalizedInputMetadata?.pluginKey,
        );
        if (alias && normalizedInputMetadata.pluginKey !== alias.replacementPluginKey) {
          const candidateRows = await db
            .select({
              id: plugins.id,
              pluginKey: plugins.pluginKey,
              status: plugins.status,
              manifestJson: plugins.manifestJson,
            })
            .from(plugins)
            .where(inArray(plugins.pluginKey, [alias.retiredPluginKey, alias.replacementPluginKey]));
          const retiredRow = candidateRows.find((row) => row.pluginKey === alias.retiredPluginKey);
          const replacementRow = candidateRows.find(
            (row) =>
              row.pluginKey === alias.replacementPluginKey &&
              row.status === "ready" &&
              row.manifestJson?.environmentDrivers?.some(
                (driver) => driver.driverKey === alias.driverKey && driver.kind === "sandbox_provider",
              ),
          );
          if (
            replacementRow &&
            (!retiredRow || retiredRow.status === "uninstalled") &&
            (normalizedInputMetadata.pluginKey === alias.retiredPluginKey ||
              (retiredRow && normalizedInputMetadata.pluginId === retiredRow.id))
          ) {
            normalizedInputMetadata = {
              ...normalizedInputMetadata,
              pluginId: replacementRow.id,
              pluginKey: replacementRow.pluginKey,
            };
          }
        }
      }
      const now = new Date();
      const replacementLeaseId = input.replacesReusableLeaseId ? randomUUID() : null;
      const values = {
        ...(replacementLeaseId ? { id: replacementLeaseId } : {}),
        companyId: input.companyId,
        environmentId: input.environmentId,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        issueId: input.issueId ?? null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        status: "active" as const,
        leasePolicy: input.leasePolicy ?? "ephemeral",
        provider: input.provider ?? null,
        providerLeaseId: input.providerLeaseId ?? null,
        acquiredAt: now,
        lastUsedAt: now,
        expiresAt: input.expiresAt ?? null,
        releasedAt: null,
        failureReason: null,
        cleanupStatus: null,
        // The holder stamp is written with the row that makes the lease active.
        metadata: withEnvironmentLeaseController(withoutReusableLeaseHandoff(withoutCleanupVerification(normalizedInputMetadata))),
        createdAt: now,
        updatedAt: now,
      };
      if (
        (input.replacesReusableLeaseId || input.reusesReusableLeaseId) &&
        ((!input.executionWorkspaceId && (!input.issueId || typeof input.metadata?.agentId !== "string")) || !input.providerLeaseId)
      ) {
        throw new Error(
          "A reusable lease handoff requires a workspace or agent-bound task, and a provider lease id.",
        );
      }
      if (input.reusesReusableLeaseId && !input.heartbeatRunId) {
        throw new Error(
          "A same-run reusable lease reacquisition requires a heartbeat run id.",
        );
      }
      if (input.replacesReusableLeaseId && input.reusesReusableLeaseId) {
        throw new Error(
          "A reusable lease cannot be replaced and reacquired in the same operation.",
        );
      }
      const mutatedLeaseId = input.replacesReusableLeaseId ?? input.reusesReusableLeaseId;
      if (mutatedLeaseId) {
        clearWarmPreparedLeaseIdentitySynced(db, {
          companyId: input.companyId,
          leaseId: mutatedLeaseId,
        });
      }
      const row =
        input.assertCompanyBinding ||
        input.replacesReusableLeaseId ||
        input.reusesReusableLeaseId
          ? await db.transaction(async (tx) => {
              if (input.replacesReusableLeaseId && input.replacesReusableLeasePreviousRunId !== undefined && !input.assertCompanyBinding) {
                const handoff = createReusableLeaseHandoff(
                  { ...values, id: input.replacesReusableLeaseId, heartbeatRunId: input.replacesReusableLeasePreviousRunId },
                  { ...values, id: replacementLeaseId! },
                );
                values.metadata = { ...values.metadata, reusableLeasePredecessor: handoff };
                const [, , retired, insertedRows] = await Promise.all([
                  input.heartbeatRunId
                    ? notifyNativeEnvironmentSettlement(tx, { companyId: input.companyId, runId: input.heartbeatRunId })
                    : Promise.resolve(),
                  notifyChatInboundWakeNotices(tx, { companyId: input.companyId }),
                  tx
                    .update(environmentLeases)
                    .set({
                      status: "expired",
                      releasedAt: now,
                      lastUsedAt: now,
                      updatedAt: now,
                      cleanupStatus: "success",
                      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ reusableLeaseSuccessor: handoff })}::jsonb`,
                    })
                    .where(
                      and(
                        eq(environmentLeases.id, input.replacesReusableLeaseId),
                        eq(environmentLeases.companyId, input.companyId),
                        eq(environmentLeases.environmentId, input.environmentId),
                        sql`${environmentLeases.heartbeatRunId} is not distinct from ${input.replacesReusableLeasePreviousRunId}::uuid`,
                        sql`${environmentLeases.provider} is not distinct from ${input.provider ?? null}`,
                        input.executionWorkspaceId
                          ? eq(environmentLeases.executionWorkspaceId, input.executionWorkspaceId)
                          : and(
                              isNull(environmentLeases.executionWorkspaceId),
                              eq(environmentLeases.issueId, input.issueId!),
                              sql`${environmentLeases.metadata}->>'agentId' = ${input.metadata!.agentId}`,
                            ),
                        eq(environmentLeases.leasePolicy, "reuse_by_environment"),
                        eq(
                          environmentLeases.providerLeaseId,
                          input.providerLeaseId!,
                        ),
                        inArray(environmentLeases.status, [
                          "released",
                          "retained",
                        ]),
                        sql`not (coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? ${SUPERSEDED_REUSABLE_SANDBOX_KEY})`,
                        sql`not (coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? 'portableTaskSuccessor')`,
                      ),
                    )
                    .returning({ id: environmentLeases.id }),
                  tx.insert(environmentLeases).values(values).returning(),
                ]);
                if (retired.length !== 1) {
                  throw conflict(
                    "Reusable sandbox lease ownership changed during acquisition.",
                  );
                }
                return insertedRows[0] ?? null;
              }
              await Promise.all([
                input.heartbeatRunId
                  ? notifyNativeEnvironmentSettlement(tx, { companyId: input.companyId, runId: input.heartbeatRunId })
                  : Promise.resolve(),
                input.assertCompanyBinding
                  ? assertEnvironmentCompanyBinding(tx as unknown as Db, input.environmentId, input.companyId, { inTransaction: true })
                  : Promise.resolve(),
                input.replacesReusableLeaseId
                  ? notifyChatInboundWakeNotices(tx, { companyId: input.companyId })
                  : Promise.resolve(),
              ]);
              if (input.replacesReusableLeaseId && input.replacesReusableLeasePreviousRunId !== undefined) {
                const handoff = createReusableLeaseHandoff(
                  { ...values, id: input.replacesReusableLeaseId, heartbeatRunId: input.replacesReusableLeasePreviousRunId },
                  { ...values, id: replacementLeaseId! },
                );
                values.metadata = { ...values.metadata, reusableLeasePredecessor: handoff };
                const [retired, insertedRows] = await Promise.all([
                  tx
                    .update(environmentLeases)
                    .set({
                      status: "expired",
                      releasedAt: now,
                      lastUsedAt: now,
                      updatedAt: now,
                      cleanupStatus: "success",
                      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ reusableLeaseSuccessor: handoff })}::jsonb`,
                    })
                    .where(
                      and(
                        eq(environmentLeases.id, input.replacesReusableLeaseId),
                        eq(environmentLeases.companyId, input.companyId),
                        eq(environmentLeases.environmentId, input.environmentId),
                        sql`${environmentLeases.heartbeatRunId} is not distinct from ${input.replacesReusableLeasePreviousRunId}::uuid`,
                        sql`${environmentLeases.provider} is not distinct from ${input.provider ?? null}`,
                        input.executionWorkspaceId
                          ? eq(environmentLeases.executionWorkspaceId, input.executionWorkspaceId)
                          : and(
                              isNull(environmentLeases.executionWorkspaceId),
                              eq(environmentLeases.issueId, input.issueId!),
                              sql`${environmentLeases.metadata}->>'agentId' = ${input.metadata!.agentId}`,
                            ),
                        eq(environmentLeases.leasePolicy, "reuse_by_environment"),
                        eq(
                          environmentLeases.providerLeaseId,
                          input.providerLeaseId!,
                        ),
                        inArray(environmentLeases.status, [
                          "released",
                          "retained",
                        ]),
                        sql`not (coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? ${SUPERSEDED_REUSABLE_SANDBOX_KEY})`,
                        sql`not (coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? 'portableTaskSuccessor')`,
                      ),
                    )
                    .returning({ id: environmentLeases.id }),
                  tx.insert(environmentLeases).values(values).returning(),
                ]);
                if (retired.length !== 1) {
                  throw conflict(
                    "Reusable sandbox lease ownership changed during acquisition.",
                  );
                }
                return insertedRows[0] ?? null;
              }
              if (input.replacesReusableLeaseId) {
                const retired = await tx
                  .update(environmentLeases)
                  .set({
                    status: "expired",
                    releasedAt: now,
                    lastUsedAt: now,
                    updatedAt: now,
                    cleanupStatus: "success",
                  })
                  .where(
                    and(
                      eq(environmentLeases.id, input.replacesReusableLeaseId),
                      eq(environmentLeases.companyId, input.companyId),
                      eq(environmentLeases.environmentId, input.environmentId),
                      sql`${environmentLeases.provider} is not distinct from ${input.provider ?? null}`,
                      input.executionWorkspaceId
                        ? eq(environmentLeases.executionWorkspaceId, input.executionWorkspaceId)
                        : and(
                            isNull(environmentLeases.executionWorkspaceId),
                            eq(environmentLeases.issueId, input.issueId!),
                            sql`${environmentLeases.metadata}->>'agentId' = ${input.metadata!.agentId}`,
                          ),
                      eq(environmentLeases.leasePolicy, "reuse_by_environment"),
                      eq(
                        environmentLeases.providerLeaseId,
                        input.providerLeaseId!,
                      ),
                      inArray(environmentLeases.status, [
                        "released",
                        "retained",
                      ]),
                      // A source whose harness backup was restored into another
                      // lease holds older session state. That claim and this
                      // handoff compete on this row, so only one of them wins.
                      sql`not (coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? ${SUPERSEDED_REUSABLE_SANDBOX_KEY})`,
                      sql`not (coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? 'portableTaskSuccessor')`,
                    ),
                  )
                  .returning();
                if (retired.length !== 1) {
                  throw conflict(
                    "Reusable sandbox lease ownership changed during acquisition.",
                  );
                }
                const handoff = createReusableLeaseHandoff(retired[0]!, { ...values, id: replacementLeaseId! });
                values.metadata = { ...values.metadata, reusableLeasePredecessor: handoff };
                const [, insertedRows] = await Promise.all([
                  tx.update(environmentLeases).set({ metadata: {
                    ...retired[0]!.metadata, reusableLeaseSuccessor: handoff,
                  } }).where(eq(environmentLeases.id, retired[0]!.id)),
                  tx.insert(environmentLeases).values(values).returning(),
                ]);
                return insertedRows[0] ?? null;
              }
              if (input.reusesReusableLeaseId) {
                const [previous] = await tx.select({ metadata: environmentLeases.metadata }).from(environmentLeases)
                  .where(and(eq(environmentLeases.id, input.reusesReusableLeaseId), eq(environmentLeases.companyId, input.companyId))).for("update");
                const reacquired = await tx
                  .update(environmentLeases)
                  .set({
                    status: "active",
                    releasedAt: null,
                    lastUsedAt: now,
                    expiresAt: input.expiresAt ?? null,
                    failureReason: null,
                    cleanupStatus: null,
                    metadata: withEnvironmentLeaseController(
                      preserveReusableLeaseHandoff(previous?.metadata ?? null, withoutCleanupVerification(input.metadata))),
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(environmentLeases.id, input.reusesReusableLeaseId),
                      eq(environmentLeases.companyId, input.companyId),
                      eq(environmentLeases.environmentId, input.environmentId),
                      input.executionWorkspaceId
                        ? eq(environmentLeases.executionWorkspaceId, input.executionWorkspaceId)
                        : and(
                            isNull(environmentLeases.executionWorkspaceId),
                            eq(environmentLeases.issueId, input.issueId!),
                            sql`${environmentLeases.metadata}->>'agentId' = ${input.metadata!.agentId}`,
                          ),
                      eq(
                        environmentLeases.heartbeatRunId,
                        input.heartbeatRunId!,
                      ),
                      eq(environmentLeases.leasePolicy, "reuse_by_environment"),
                      eq(
                        environmentLeases.providerLeaseId,
                        input.providerLeaseId!,
                      ),
                      inArray(environmentLeases.status, [
                        "active",
                        "released",
                        "retained",
                      ]),
                    ),
                  )
                  .returning()
                  .then((rows) => rows[0] ?? null);
                if (!reacquired) {
                  throw conflict(
                    "Reusable sandbox lease ownership changed during reacquisition.",
                  );
                }
                return reacquired;
              }
              return tx
                .insert(environmentLeases)
                .values(values)
                .returning()
                .then((rows) => rows[0] ?? null);
            })
          : await db.transaction(async tx => {
              if (input.heartbeatRunId) await notifyNativeEnvironmentSettlement(tx, {
                companyId: input.companyId, runId: input.heartbeatRunId,
              });
              return tx.insert(environmentLeases).values(values).returning().then(rows => rows[0] ?? null);
            });
      if (!row) {
        throw new Error("Failed to acquire environment lease");
      }
      if (mutatedLeaseId) {
        clearWarmPreparedLeaseIdentitySynced(
          db,
          { companyId: input.companyId, leaseId: mutatedLeaseId },
          { publish: true, reason: "acquireLease:reusable" },
        );
      }
      return toEnvironmentLease(row);
    },

    tryFastRotateAttachedPluginTaskLease: async (input: {
      companyId: string;
      environmentId: string;
      executionWorkspaceId: string | null;
      issueId: string;
      heartbeatRunId: string;
      agentId: string;
      pluginId: string;
      expectedPluginUpdatedAtIso?: string;
      driverKey: string;
      provider: string;
      expectedProviderLeaseId: string;
      expectedFingerprint: string;
      checkSessionHandoff: boolean;
      assertCompanyBinding?: boolean;
      runnerTaskResumeSessionId?: string | null;
      providerMetadata?: Record<string, unknown>;
      expiresAt?: Date | null;
      overlayMetadata: Record<string, unknown>;
    }): Promise<EnvironmentLease | null> => {
      if (typeof (db as { execute?: unknown }).execute !== "function") {
        return null;
      }
      clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId });
      const now = new Date();
      const nowIso = now.toISOString();
      const replacementLeaseId = randomUUID();
      const handoffId = randomUUID();
      const stampedOverlay = withEnvironmentLeaseController(
        withoutReusableLeaseHandoff(withoutCleanupVerification(input.overlayMetadata)),
      );
      const notificationPairs = buildReusableLeaseAcquireNotificationPairs(
        input.companyId,
        input.heartbeatRunId,
      );
      const pluginCurrentSql = input.expectedPluginUpdatedAtIso
        ? sql`EXISTS (
            SELECT 1 FROM ${plugins} p
            WHERE p.id = ${input.pluginId}::uuid
              AND p.status = 'ready'
              AND date_trunc('milliseconds', p.updated_at) = date_trunc('milliseconds', ${input.expectedPluginUpdatedAtIso}::timestamptz)
          )`
        : sql`true`;
      return withSingleStatementDatabaseWork(
        db,
        async (workConnection, { statementFenceToken, getCommitNotifications }) => {
          for (const [topic, hint] of notificationPairs) {
            publishDatabaseWorkSettled(workConnection, topic, hint);
          }
          const commitNotifications = getCommitNotifications();
          const fastRows = await db.execute<
            Parameters<typeof mapRawCteEnvironmentLeaseRow>[0]
          >(sql`
            WITH statement_fence AS MATERIALIZED (
              SELECT pg_advisory_xact_lock(hashtextextended(${statementFenceToken}, 0)) AS fenced
            ),
            run_lock AS MATERIALIZED (
              SELECT hr.id
              FROM ${heartbeatRuns} hr
              WHERE EXISTS (SELECT 1 FROM statement_fence)
                AND hr.id = ${input.heartbeatRunId}::uuid
                AND hr.company_id = ${input.companyId}::uuid
                AND hr.status = 'running'
                AND (hr.result_json -> 'startupCancellation') IS NULL
                AND (
                  hr.runtime_mode = 'native'
                  OR hr.controller_boot_id IS NULL
                  OR (
                    hr.controller_boot_id = ${legacyControllerBootId}::uuid
                    AND hr.controller_lease_expires_at > clock_timestamp()
                  )
                )
              FOR NO KEY UPDATE
            ),
            env_guard AS (
              ${
                input.assertCompanyBinding
                  ? sql`SELECT e.id
                    FROM ${environments} e
                    WHERE EXISTS (SELECT 1 FROM run_lock)
                      AND e.id = ${input.environmentId}::uuid
                      AND ${pluginCurrentSql}
                      AND (
                        NOT EXISTS (
                          SELECT 1 FROM ${builtInManagedResources} bmr
                          WHERE bmr.resource_kind = 'environment'
                            AND bmr.resource_id = ${input.environmentId}
                        )
                        OR EXISTS (
                          SELECT 1 FROM ${builtInManagedResources} bmr
                          WHERE bmr.resource_kind = 'environment'
                            AND bmr.resource_id = ${input.environmentId}
                            AND bmr.company_id = ${input.companyId}::uuid
                        )
                      )
                    FOR KEY SHARE`
                  : sql`SELECT 1 AS id
                    WHERE EXISTS (SELECT 1 FROM run_lock)
                      AND ${pluginCurrentSql}`
              }
            ),
            candidates AS (
              SELECT
                el.id,
                el.heartbeat_run_id,
                el.status,
                el.lease_policy,
                el.provider,
                el.provider_lease_id,
                el.expires_at,
                el.metadata
              FROM ${environmentLeases} el
              WHERE EXISTS (SELECT 1 FROM env_guard)
                AND el.company_id = ${input.companyId}::uuid
                AND el.environment_id = ${input.environmentId}::uuid
                AND (
                  (el.heartbeat_run_id = ${input.heartbeatRunId}::uuid AND el.status = 'active')
                  OR (
                    el.status IN ('retained', 'pending_cleanup')
                    AND el.issue_id = ${input.issueId}::uuid
                    AND el.execution_workspace_id IS NOT DISTINCT FROM ${input.executionWorkspaceId}::uuid
                    AND el.metadata->>'agentId' = ${input.agentId}
                    AND el.metadata->>'driverKey' = ${input.driverKey}
                    AND el.metadata->'portableTaskSuccessor' IS NULL
                  )
                )
              FOR UPDATE
            ),
            eligible AS (
              SELECT
                c.id,
                c.heartbeat_run_id,
                c.expires_at,
                c.metadata,
                jsonb_build_object(
                  'schema', 'paperclip.reusable-lease-handoff.v1',
                  'previousLeaseId', c.id::text,
                  'successorLeaseId', ${replacementLeaseId}::text,
                  'previousRunId', c.heartbeat_run_id::text,
                  'successorRunId', ${input.heartbeatRunId}::text,
                  'companyId', ${input.companyId}::text,
                  'environmentId', ${input.environmentId}::text,
                  'workspaceId', ${input.executionWorkspaceId}::text,
                  'issueId', ${input.issueId}::text,
                  'agentId', ${input.agentId}::text,
                  'provider', ${input.provider}::text,
                  'providerLeaseId', ${input.expectedProviderLeaseId}::text,
                  'recordedAt', ${nowIso}::text,
                  'handoffId', ${handoffId}::text
                ) AS handoff
              FROM candidates c
              WHERE (SELECT count(*) FROM candidates) = 1
                AND c.status = 'retained'
                AND c.lease_policy = 'reuse_by_environment'
                AND c.provider = ${input.provider}
                AND c.provider_lease_id = ${input.expectedProviderLeaseId}
                AND c.heartbeat_run_id IS NOT NULL
                AND c.heartbeat_run_id <> ${input.heartbeatRunId}::uuid
                AND (c.expires_at IS NULL OR c.expires_at > ${nowIso}::timestamptz)
                AND c.metadata->>'pluginId' = ${input.pluginId}
                AND c.metadata->>'runnerTaskFingerprint' = ${input.expectedFingerprint}
                AND NOT (coalesce(c.metadata, '{}'::jsonb) ? ${SUPERSEDED_REUSABLE_SANDBOX_KEY})
                AND NOT (coalesce(c.metadata, '{}'::jsonb) ? 'portableTaskSuccessor')
                AND ${
                  input.checkSessionHandoff
                    ? sql`(
                        ${
                          input.runnerTaskResumeSessionId === undefined
                            ? sql`true`
                            : input.runnerTaskResumeSessionId === null
                              ? sql`false`
                              : sql`(c.metadata #>> '{runnerTaskIdentity,sessionId}') = ${input.runnerTaskResumeSessionId}`
                        }
                        AND NOT (
                          coalesce(btrim(c.metadata->>'runnerTaskAccountIdentity'), '') <> ''
                          AND coalesce(btrim(c.metadata #>> '{providerMetadata,ownershipGeneration}'), '') <> ''
                        )
                      )`
                    : sql`true`
                }
            ),
            retired AS (
              UPDATE ${environmentLeases} el
              SET
                status = 'expired',
                released_at = ${nowIso}::timestamptz,
                last_used_at = ${nowIso}::timestamptz,
                updated_at = ${nowIso}::timestamptz,
                cleanup_status = 'success',
                metadata = coalesce(el.metadata, '{}'::jsonb) || jsonb_build_object('reusableLeaseSuccessor', e.handoff)
              FROM eligible e
              WHERE el.id = e.id
              RETURNING e.id AS previous_id, e.expires_at, e.metadata AS previous_metadata, e.handoff
            ),
            inserted AS (
              INSERT INTO ${environmentLeases} (
                id,
                company_id,
                environment_id,
                execution_workspace_id,
                issue_id,
                heartbeat_run_id,
                status,
                lease_policy,
                provider,
                provider_lease_id,
                acquired_at,
                last_used_at,
                expires_at,
                released_at,
                failure_reason,
                cleanup_status,
                metadata,
                created_at,
                updated_at
              )
              SELECT
                ${replacementLeaseId}::uuid,
                ${input.companyId}::uuid,
                ${input.environmentId}::uuid,
                ${input.executionWorkspaceId}::uuid,
                ${input.issueId}::uuid,
                ${input.heartbeatRunId}::uuid,
                'active',
                'reuse_by_environment',
                ${input.provider},
                ${input.expectedProviderLeaseId},
                ${nowIso}::timestamptz,
                ${nowIso}::timestamptz,
                ${
                  input.expiresAt !== undefined
                    ? input.expiresAt === null
                      ? sql`NULL::timestamptz`
                      : sql`${input.expiresAt.toISOString()}::timestamptz`
                    : sql`r.expires_at`
                },
                NULL,
                NULL,
                NULL,
                (
                  (
                    coalesce(r.previous_metadata, '{}'::jsonb)
                    - 'portableTaskPreviousLeaseId'
                    - 'portableTaskPredecessor'
                    - 'portableTaskSuccessor'
                    - 'portableTaskOwnershipReady'
                    - 'portableTaskCheckpointUnavailable'
                    - 'reusableLeaseSuccessor'
                    - 'reusableLeasePredecessor'
                    - 'cleanupVerification'
                  )
                  || jsonb_build_object(
                    'runnerTaskReused', true,
                    'runnerTaskPreviousLeaseId', r.previous_id::text,
                    'providerMetadata', ${
                      input.providerMetadata !== undefined
                        ? sql`${JSON.stringify(input.providerMetadata)}::jsonb`
                        : sql`coalesce(r.previous_metadata->'providerMetadata', '{}'::jsonb)`
                    }
                  )
                  || ${JSON.stringify(stampedOverlay)}::jsonb
                  || jsonb_build_object('reusableLeasePredecessor', r.handoff)
                ),
                ${nowIso}::timestamptz,
                ${nowIso}::timestamptz
              FROM retired r
              RETURNING
                id::text AS "id",
                company_id::text AS "companyId",
                environment_id::text AS "environmentId",
                execution_workspace_id::text AS "executionWorkspaceId",
                issue_id::text AS "issueId",
                heartbeat_run_id::text AS "heartbeatRunId",
                status AS "status",
                lease_policy AS "leasePolicy",
                provider AS "provider",
                provider_lease_id AS "providerLeaseId",
                acquired_at AS "acquiredAt",
                last_used_at AS "lastUsedAt",
                expires_at AS "expiresAt",
                released_at AS "releasedAt",
                failure_reason AS "failureReason",
                cleanup_status AS "cleanupStatus",
                metadata AS "metadata",
                created_at AS "createdAt",
                updated_at AS "updatedAt"
            ),
            notify_remote AS MATERIALIZED (
              SELECT pg_notify(${DATABASE_WORK_CHANNEL}, payload)
              FROM jsonb_array_elements_text(${JSON.stringify(commitNotifications)}::jsonb) AS n(payload)
              WHERE EXISTS (SELECT 1 FROM inserted)
            )
            SELECT ins.*
            FROM inserted ins
            LEFT JOIN LATERAL (SELECT count(*)::int FROM notify_remote) _nr ON true
          `);
          const fastList = Array.isArray(fastRows)
            ? fastRows
            : ((fastRows as { rows?: typeof fastRows }).rows ?? []);
          const inserted = fastList[0];
          if (!inserted) {
            return null;
          }
          const leaseSnapshot = toEnvironmentLease(mapRawCteEnvironmentLeaseRow(inserted));
          const previousLeaseId =
            typeof leaseSnapshot.metadata?.runnerTaskPreviousLeaseId === "string"
              ? leaseSnapshot.metadata.runnerTaskPreviousLeaseId
              : undefined;
          clearWarmPreparedLeaseIdentitySynced(
            db,
            {
              companyId: input.companyId,
              ...(previousLeaseId ? { leaseId: previousLeaseId } : {}),
            },
            { publish: true, reason: "tryFastRotateAttachedPluginTaskLease" },
          );
          fastRotatedControllerFencedLeases.add(leaseSnapshot);
          return leaseSnapshot;
        },
      );
    },

    syncFastRotatedAttachedPluginTaskLeaseResume: async (input: {
      companyId: string;
      heartbeatRunId: string;
      leaseId: string;
      expiresAt: Date | null | undefined;
      providerMetadata: Record<string, unknown>;
    }): Promise<EnvironmentLease | null> => {
      clearWarmPreparedLeaseIdentitySynced(db, {
        companyId: input.companyId,
        leaseId: input.leaseId,
      });
      const now = new Date();
      const [updated] = await db
        .update(environmentLeases)
        .set({
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || jsonb_build_object('providerMetadata', ${JSON.stringify(input.providerMetadata)}::jsonb)`,
          updatedAt: now,
        })
        .where(
          and(
            eq(environmentLeases.id, input.leaseId),
            eq(environmentLeases.companyId, input.companyId),
            eq(environmentLeases.heartbeatRunId, input.heartbeatRunId),
            eq(environmentLeases.status, "active"),
          ),
        )
        .returning();
      clearWarmPreparedLeaseIdentitySynced(
        db,
        { companyId: input.companyId, leaseId: input.leaseId },
        { publish: true, reason: "syncFastRotatedAttachedPluginTaskLeaseResume" },
      );
      if (!updated) return null;
      const mapped = toEnvironmentLease(updated);
      fastRotatedControllerFencedLeases.add(mapped);
      return mapped;
    },

    revertFastRotatedAttachedPluginTaskLease: async (input: {
      companyId: string;
      heartbeatRunId: string;
      fastLeaseId: string;
      previousLeaseId: string;
    }): Promise<boolean> => {
      if (typeof (db as { execute?: unknown }).execute !== "function") {
        return false;
      }
      clearWarmPreparedLeaseIdentitySynced(db, {
        companyId: input.companyId,
        leaseId: input.fastLeaseId,
      });
      clearWarmPreparedLeaseIdentitySynced(db, {
        companyId: input.companyId,
        leaseId: input.previousLeaseId,
      });
      const nowIso = new Date().toISOString();
      const notificationPairs = buildReusableLeaseAcquireNotificationPairs(
        input.companyId,
        input.heartbeatRunId,
      );
      return withSingleStatementDatabaseWork(
        db,
        async (workConnection, { statementFenceToken, getCommitNotifications }) => {
          for (const [topic, hint] of notificationPairs) {
            publishDatabaseWorkSettled(workConnection, topic, hint);
          }
          const commitNotifications = getCommitNotifications();
          const rows = await db.execute<{ restored_id: string }>(sql`
            WITH statement_fence AS MATERIALIZED (
              SELECT pg_advisory_xact_lock(hashtextextended(${statementFenceToken}, 0)) AS fenced
            ),
            deleted AS (
              DELETE FROM ${environmentLeases} el
              WHERE EXISTS (SELECT 1 FROM statement_fence)
                AND el.id = ${input.fastLeaseId}::uuid
                AND el.company_id = ${input.companyId}::uuid
                AND el.heartbeat_run_id = ${input.heartbeatRunId}::uuid
                AND el.status = 'active'
                AND el.released_at IS NULL
                AND (el.metadata -> 'pluginLeaseCleanupMethod') IS NULL
                AND (el.metadata -> 'runnerTaskStartup') IS NULL
                AND (el.metadata -> 'runnerTaskStartupCleanup') IS NULL
                AND coalesce(el.metadata #>> '{runnerTaskIdentity,runId}', '') <> ${input.heartbeatRunId}
              RETURNING el.id
            ),
            restored AS (
              UPDATE ${environmentLeases} prev
              SET
                status = 'retained',
                released_at = NULL,
                cleanup_status = NULL,
                updated_at = ${nowIso}::timestamptz,
                metadata = coalesce(prev.metadata, '{}'::jsonb) - 'reusableLeaseSuccessor'
              WHERE EXISTS (SELECT 1 FROM deleted)
                AND prev.id = ${input.previousLeaseId}::uuid
                AND prev.company_id = ${input.companyId}::uuid
                AND prev.status = 'expired'
                AND (prev.metadata #>> '{reusableLeaseSuccessor,successorLeaseId}') = ${input.fastLeaseId}
              RETURNING prev.id::text AS restored_id
            ),
            notify_remote AS MATERIALIZED (
              SELECT pg_notify(${DATABASE_WORK_CHANNEL}, payload)
              FROM jsonb_array_elements_text(${JSON.stringify(commitNotifications)}::jsonb) AS n(payload)
              WHERE EXISTS (SELECT 1 FROM restored)
            )
            SELECT r.restored_id
            FROM restored r
            LEFT JOIN LATERAL (SELECT count(*)::int FROM notify_remote) _nr ON true
          `);
          const list = Array.isArray(rows)
            ? rows
            : ((rows as { rows?: Array<{ restored_id: string }> }).rows ?? []);
          clearWarmPreparedLeaseIdentitySynced(db, {
            companyId: input.companyId,
            leaseId: input.previousLeaseId,
          });
          clearWarmPreparedLeaseIdentitySynced(
            db,
            { companyId: input.companyId, leaseId: input.fastLeaseId },
            { publish: true, reason: "revertFastRotatedAttachedPluginTaskLease" },
          );
          return list.length > 0;
        },
      );
    },

    releaseLease: async (
      id: string,
      status: Extract<EnvironmentLeaseStatus, "released" | "expired" | "failed" | "retained" | "pending_cleanup"> = "released",
      options?: {
        expectedPendingCleanupAttemptId?: string;
        failureReason?: string;
        cleanupStatus?: EnvironmentLeaseCleanupStatus;
        remoteExecutionTermination?: Record<string, unknown>;
      },
    ) => {
      clearWarmPreparedLeaseIdentitySynced(db, { leaseId: id });
      let releasedCompanyId: string | undefined;
      const now = new Date();
      const releaseMetadata = options?.remoteExecutionTermination
        ? sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ remoteExecutionTermination: options.remoteExecutionTermination })}::jsonb`
        : sql`${environmentLeases.metadata} - 'remoteExecutionTermination'`;
      const cleanupSettled = options?.expectedPendingCleanupAttemptId && options.cleanupStatus === "success"
        && status !== "pending_cleanup";
      const row = await db.transaction(async tx => {
        if (options?.remoteExecutionTermination?.state === "destroyed") {
          // Workspace preparation locks its authority before the lease. Keep
          // that order when confirmed destruction clears the same authority.
          const [identity] = await tx.select({ companyId: environmentLeases.companyId }).from(environmentLeases)
            .where(eq(environmentLeases.id, id));
          if (identity) await tx.select({ id: executionWorkspaces.id }).from(executionWorkspaces).where(and(
            eq(executionWorkspaces.companyId, identity.companyId),
            sql`${executionWorkspaces.metadata}->'remoteWorkspace'->'location'->>'leaseId' = ${id}`,
          )).orderBy(asc(executionWorkspaces.id)).for("update");
        }
        const condition = and(eq(environmentLeases.id, id), options?.expectedPendingCleanupAttemptId
          ? and(eq(environmentLeases.status, "pending_cleanup"),
              sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' = ${options.expectedPendingCleanupAttemptId}`)
          : undefined);
        const [previous] = await tx.select({ companyId: environmentLeases.companyId, issueId: environmentLeases.issueId,
          heartbeatRunId: environmentLeases.heartbeatRunId, status: environmentLeases.status,
          cleanupStatus: environmentLeases.cleanupStatus, releasedAt: environmentLeases.releasedAt,
          creationOperationId: sql<string | null>`${environmentLeases.metadata}->>'creationOperationId'`,
        }).from(environmentLeases).where(condition).for("update");
        if (!previous) return null;
        releasedCompanyId = previous.companyId;
        await notifyEnvironmentCleanup(tx, { companyId: previous.companyId, runId: previous.heartbeatRunId ?? undefined, leaseId: id });
        if (previous.heartbeatRunId && (previous.status !== status ||
            (options?.cleanupStatus !== undefined && previous.cleanupStatus !== options.cleanupStatus) ||
            (status !== "retained" && !previous.releasedAt))) {
          await notifyChatInboundWakeNotices(tx, {
            companyId: previous.companyId, issueId: previous.issueId ?? undefined, runId: previous.heartbeatRunId,
          });
        }
        if (previous.heartbeatRunId && ["active", "pending_cleanup"].includes(previous.status)
            && status !== "pending_cleanup") {
          await notifyRetainedNativeSessionCleanup(tx, {
            companyId: previous.companyId, runId: previous.heartbeatRunId,
          });
          // Messages saved behind a finished run wait for its cleanup to
          // settle. Reconsider them through normal deferred admission.
          await notifyDeferredExecutionWork(tx, { companyId: previous.companyId });
          await promoteDeferredWorkIntents(tx, { companyId: previous.companyId, trigger: "lock_released", issueId: previous.issueId,
            runId: previous.heartbeatRunId });
        }
        if (previous.creationOperationId && previous.status === "pending_cleanup" && options?.cleanupStatus === "success" && status !== "pending_cleanup") {
          await tx.update(sandboxCreationOperations).set({ state: "resolved", updatedAt: now })
            .where(and(eq(sandboxCreationOperations.id, previous.creationOperationId), eq(sandboxCreationOperations.companyId, previous.companyId),
              eq(sandboxCreationOperations.leaseId, id), eq(sandboxCreationOperations.state, "cleanup_pending")));
        }
        const released = await tx.update(environmentLeases)
        .set({
          status,
          releasedAt: status === "retained" ? null : now,
          lastUsedAt: now,
          updatedAt: now,
          ...(options?.failureReason !== undefined ? { failureReason: options.failureReason } : {}),
          ...(options?.cleanupStatus !== undefined ? { cleanupStatus: options.cleanupStatus } : {}),
          // A later release without a receipt cannot reuse an earlier stop's
          // authority (for example after a same-run lease resume).
          metadata: cleanupSettled
            ? sql`coalesce(${releaseMetadata}, '{}'::jsonb) || '{"pendingCleanupInFlight":false,"pendingCleanupLeaseExpiresAtMs":0}'::jsonb`
            : releaseMetadata,
        })
        .where(condition)
        .returning()
        .then((rows) => rows[0] ?? null);
        if (released) await clearRemoteWorkspaceLocationForReleasedLease({ db: tx, lease: toEnvironmentLease(released) });
        return released;
      }).finally(() => {
        clearWarmPreparedLeaseIdentitySynced(
          db,
          { ...(releasedCompanyId ? { companyId: releasedCompanyId } : {}), leaseId: id },
          { publish: true, reason: `releaseLease:${status}` },
        );
      });
      return row ? toEnvironmentLease(row) : null;
    },

    /**
     * Record a lease-less orphan sandbox directly in the terminal
     * `pending_cleanup` state with one atomic insert. The sweep reads a row with
     * status `pending_cleanup` and cleanup status `failed`, so this insert makes
     * the orphan visible to recovery immediately. It never passes through the
     * `active` state, so a process or database crash cannot strand the row in an
     * intermediate state that no sweep finds. The insert skips the company
     * binding assertion, so it records the orphan even for a foreign-bound
     * environment.
     *
     * The insert runs in a transaction that first locks the environment row with
     * `for update`. The delete path (`removeIfDeletable`) refuses a delete while a
     * `pending_cleanup` lease exists, so this lock serializes the two writes:
     *
     * - The environment still exists: the insert records the orphan with the
     *   environment reference. A concurrent delete blocks on the lock, then its
     *   `not exists (pending_cleanup)` predicate fails, so the delete refuses.
     * - The environment is already gone (a delete won the race before this
     *   insert): the insert records the orphan with a null environment
     *   reference. The row carries the immutable provider metadata the sweep
     *   needs, so the teardown still runs. This closes the window the finding
     *   describes, where the foreign-key insert fails after a delete.
     */
    insertPendingCleanupLease: async (input: {
      companyId: string;
      environmentId: string;
      executionWorkspaceId?: string | null;
      issueId?: string | null;
      heartbeatRunId?: string | null;
      provider?: string | null;
      providerLeaseId?: string | null;
      metadata?: Record<string, unknown> | null;
      failureReason: string;
    }): Promise<EnvironmentLease> => {
      const now = new Date();
      const row = await db.transaction(async (tx) => {
        // Lock the environment row so a concurrent delete cannot commit between
        // this read and the insert. An absent row means a delete already removed
        // the environment, so record the orphan with a null reference.
        const environmentRows = await tx
          .select({ id: environments.id })
          .from(environments)
          .where(eq(environments.id, input.environmentId))
          .for("update");
        const environmentIdForRow = environmentRows[0]?.id ?? null;
        await notifyEnvironmentCleanup(tx, { companyId: input.companyId, runId: input.heartbeatRunId ?? undefined });
        return tx
          .insert(environmentLeases)
          .values({
            companyId: input.companyId,
            environmentId: environmentIdForRow,
            executionWorkspaceId: input.executionWorkspaceId ?? null,
            issueId: input.issueId ?? null,
            heartbeatRunId: input.heartbeatRunId ?? null,
            status: "pending_cleanup" as const,
            leasePolicy: "ephemeral",
            provider: input.provider ?? null,
            providerLeaseId: input.providerLeaseId ?? null,
            acquiredAt: now,
            lastUsedAt: now,
            expiresAt: null,
            releasedAt: now,
            failureReason: input.failureReason,
            cleanupStatus: "failed",
            metadata: withoutReusableLeaseHandoff(withoutCleanupVerification(input.metadata)),
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .then((rows) => rows[0] ?? null);
      });
      if (!row) {
        throw new Error("Failed to record pending sandbox cleanup lease");
      }
      clearWarmPreparedLeaseIdentitySynced(
        db,
        {
          companyId: input.companyId,
          ...(input.heartbeatRunId ? { runId: input.heartbeatRunId } : {}),
        },
        { publish: true, reason: "insertPendingCleanupLease" },
      );
      return toEnvironmentLease(row);
    },

    updateLeaseMetadata: async (
      id: string,
      metadata: Record<string, unknown> | null,
    ): Promise<EnvironmentLease | null> => {
      clearWarmPreparedLeaseIdentitySynced(db, { leaseId: id });
      let updatedCompanyId: string | undefined;
      const row = await db.transaction(async tx => {
        const [lease] = await tx.select({ companyId: environmentLeases.companyId, heartbeatRunId: environmentLeases.heartbeatRunId, metadata: environmentLeases.metadata })
          .from(environmentLeases).where(eq(environmentLeases.id, id)).for("update");
        if (!lease) return null;
        updatedCompanyId = lease.companyId;
        await notifyEnvironmentCleanup(tx, { companyId: lease.companyId, runId: lease.heartbeatRunId ?? undefined, leaseId: id });
        return tx.update(environmentLeases)
        .set({
          metadata: preserveReusableLeaseHandoff(lease.metadata, withoutCleanupVerification(metadata)),
          lastUsedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(environmentLeases.id, id))
        .returning()
        .then((rows) => rows[0] ?? null);
      }).finally(() => {
        clearWarmPreparedLeaseIdentitySynced(
          db,
          { ...(updatedCompanyId ? { companyId: updatedCompanyId } : {}), leaseId: id },
          { publish: true, reason: "updateLeaseMetadata" },
        );
      });
      return row ? toEnvironmentLease(row) : null;
    },

    releaseLeasesForRun: async (
      heartbeatRunId: string,
      status: Extract<EnvironmentLeaseStatus, "released" | "expired" | "failed"> = "released",
    ): Promise<EnvironmentLease[]> => {
      clearWarmPreparedLeaseIdentitySynced(db, { runId: heartbeatRunId });
      let releasedCompanyId: string | undefined;
      const now = new Date();
      const rows = await db.transaction(async tx => {
        const [run] = await tx.select({ companyId: heartbeatRuns.companyId,
          issueId: sql<string | null>`coalesce(${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')` })
          .from(heartbeatRuns).where(eq(heartbeatRuns.id, heartbeatRunId)).limit(1);
        if (run) {
          releasedCompanyId = run.companyId;
          await notifyEnvironmentCleanup(tx, { companyId: run.companyId, runId: heartbeatRunId });
          await notifyRetainedNativeSessionCleanup(tx, { companyId: run.companyId, runId: heartbeatRunId });
          await notifyDeferredExecutionWork(tx, { companyId: run.companyId });
          await promoteDeferredWorkIntents(tx, { companyId: run.companyId, trigger: "lock_released",
            issueId: run.issueId && /^[0-9a-f-]{36}$/i.test(run.issueId) ? run.issueId : null, runId: heartbeatRunId });
        }
        return tx.update(environmentLeases)
        .set({
          status,
          releasedAt: now,
          lastUsedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(environmentLeases.heartbeatRunId, heartbeatRunId),
            eq(environmentLeases.status, "active"),
          ),
        )
        .returning();
      }).finally(() => {
        clearWarmPreparedLeaseIdentitySynced(
          db,
          { ...(releasedCompanyId ? { companyId: releasedCompanyId } : {}), runId: heartbeatRunId },
          { publish: true, reason: `releaseLeasesForRun:${status}` },
        );
      });
      return rows.map(toEnvironmentLease);
    },
  };
}
