import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";
import { environments } from "./environments.js";
import { executionWorkspaces } from "./execution_workspaces.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issues } from "./issues.js";

export const environmentLeases = pgTable(
  "environment_leases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    // A lease-less orphan sandbox is recorded here as a `pending_cleanup` row.
    // That row is the only durable teardown reference the cleanup sweep has for
    // the remote sandbox. So the environment reference must survive an
    // environment delete: `on delete set null` keeps the row, and the sweep
    // tears the orphan down from the row's immutable provider metadata. The
    // column is nullable so an orphan the acquire records after a concurrent
    // environment delete still persists with a null reference.
    environmentId: uuid("environment_id").references(() => environments.id, { onDelete: "set null" }),
    executionWorkspaceId: uuid("execution_workspace_id").references(() => executionWorkspaces.id, { onDelete: "set null" }),
    issueId: uuid("issue_id").references(() => issues.id, { onDelete: "set null" }),
    heartbeatRunId: uuid("heartbeat_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    status: text("status").notNull().default("active"),
    leasePolicy: text("lease_policy").notNull().default("ephemeral"),
    provider: text("provider"),
    providerLeaseId: text("provider_lease_id"),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    failureReason: text("failure_reason"),
    cleanupStatus: text("cleanup_status"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    retainedRecoveryAdoptionIdx: index("environment_leases_retained_recovery_adoption_idx")
      .on(table.heartbeatRunId).concurrently().where(sql`${table.leasePolicy} = 'retain_on_failure'
        and ${table.heartbeatRunId} is not null
        and not (coalesce(${table.metadata}, '{}'::jsonb) ? 'systemRecoveryAdoption')`),
    companyEnvironmentStatusIdx: index("environment_leases_company_environment_status_idx").on(
      table.companyId,
      table.environmentId,
      table.status,
    ),
    companyExecutionWorkspaceIdx: index("environment_leases_company_execution_workspace_idx").on(
      table.companyId,
      table.executionWorkspaceId,
    ),
    companyIssueIdx: index("environment_leases_company_issue_idx").on(table.companyId, table.issueId),
    heartbeatRunIdx: index("environment_leases_heartbeat_run_idx").on(table.heartbeatRunId),
    companyLastUsedIdx: index("environment_leases_company_last_used_idx").on(table.companyId, table.lastUsedAt),
    providerLeaseIdx: index("environment_leases_provider_lease_idx").on(table.providerLeaseId),
    // Leases that reference one native harness backup root by its scope digest
    // (backup expiration, retention and session retention checks). Partial:
    // most leases carry no backup stamp.
    nativeBackupScopeIdx: index("environment_leases_native_backup_scope_idx")
      .on(sql`(${table.metadata}->'nativeHarnessBackup'->>'sessionScopeSha256')`)
      .where(sql`(${table.metadata}->'nativeHarnessBackup'->>'sessionScopeSha256') is not null`)
      .concurrently(),
    legacyShutdownPendingIdx: index("environment_leases_legacy_shutdown_pending_idx")
      .on(table.id)
      .where(sql`${table.metadata}->'legacyShutdownWorkspaceSettlement'->>'state' = 'pending'`)
      .concurrently(),
    liveStatusIdIdx: index("environment_leases_live_status_id_idx")
      .on(table.status, table.id)
      .where(sql`${table.status} not in ('released', 'expired', 'failed')`)
      .concurrently(),
    // Idle-sleep-safety failed-lease proof branch (complements liveStatusIdIdx).
    failedStatusIdIdx: index("environment_leases_failed_status_id_idx")
      .on(table.id)
      .where(sql`${table.status} = 'failed'`)
      .concurrently(),
    retainedOrphanCandidateIdx: index("environment_leases_retained_orphan_candidate_idx")
      .on(table.id)
      .where(sql`${table.cleanupStatus} = 'success'
        and ${table.heartbeatRunId} is not null
        and ${table.provider} is not null
        and ${table.providerLeaseId} is not null
        and ((${table.status} = 'released' and ${table.leasePolicy} = 'ephemeral'
          and ${table.metadata} ? 'orphanedRunLeaseRecovery'
          and ${table.metadata} ? 'sandboxStopAndRetainReceipt')
        or (${table.leasePolicy} = 'reuse_by_environment' and ${table.status} in ('released', 'failed')
          and ${table.metadata}#>>'{remoteExecutionTermination,state}' = 'stopped')
        or (${table.status} = 'retained' and ${table.leasePolicy} = 'reuse_by_environment'
          and ${table.executionWorkspaceId} is not null))`)
      .concurrently(),
    orphanLoginIdx: index("environment_leases_orphan_login_idx")
      .on(table.id)
      .where(sql`(${table.status} = 'active' or ${table.cleanupStatus} = 'failed')
        and ${table.environmentId} is not null
        and ${table.providerLeaseId} is not null
        and jsonb_typeof(${table.metadata}->'adapterLoginSessionId') = 'string'`)
      .concurrently(),
  }),
);
