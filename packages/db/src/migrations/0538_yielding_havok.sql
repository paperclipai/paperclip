CREATE INDEX CONCURRENTLY IF NOT EXISTS "environment_leases_legacy_shutdown_pending_idx" ON "environment_leases" USING btree ("id") WHERE "environment_leases"."metadata"->'legacyShutdownWorkspaceSettlement'->>'state' = 'pending';--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "environment_leases_live_status_id_idx" ON "environment_leases" USING btree ("status","id") WHERE "environment_leases"."status" not in ('released', 'expired', 'failed');--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "environment_leases_retained_orphan_candidate_idx" ON "environment_leases" USING btree ("id") WHERE "environment_leases"."cleanup_status" = 'success'
        and "environment_leases"."heartbeat_run_id" is not null
        and "environment_leases"."provider" is not null
        and "environment_leases"."provider_lease_id" is not null
        and (("environment_leases"."status" = 'released' and "environment_leases"."lease_policy" = 'ephemeral'
          and "environment_leases"."metadata" ? 'orphanedRunLeaseRecovery'
          and "environment_leases"."metadata" ? 'sandboxStopAndRetainReceipt')
        or ("environment_leases"."lease_policy" = 'reuse_by_environment' and "environment_leases"."status" in ('released', 'failed')
          and "environment_leases"."metadata"#>>'{remoteExecutionTermination,state}' = 'stopped')
        or ("environment_leases"."status" = 'retained' and "environment_leases"."lease_policy" = 'reuse_by_environment'
          and "environment_leases"."execution_workspace_id" is not null));--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "environment_leases_orphan_login_idx" ON "environment_leases" USING btree ("id") WHERE ("environment_leases"."status" = 'active' or "environment_leases"."cleanup_status" = 'failed')
        and "environment_leases"."environment_id" is not null
        and "environment_leases"."provider_lease_id" is not null
        and jsonb_typeof("environment_leases"."metadata"->'adapterLoginSessionId') = 'string';