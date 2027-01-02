import { preparePhotonCompanyDeletion } from "./chat-channels/imessage-photon/company-retirement.js";
import { mcpCompanyDeletion } from "./public-mcp/company-deletion.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";
import { notifyCancelledWorkspacePreservation } from "./cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "./instruction-collection-notifications.js";
import { notifyDirectoryCleanup } from "./directory-cleanup-notifications.js";
import { notifyInstructionCommit } from "./instruction-commit-notifications.js";
import { notifyScheduledRetryCancellation } from "./scheduled-retry-cancellation-notifications.js";
import { notifyChatCompanyConfiguration } from "./chat-channels/configuration-work-notifications.js";
import { chatCompanyDeletion } from "./chat-channels/company-deletion.js";
import { createTailscaleCompanyDeletion } from "./connectors/tailscale/deletion.js";
import { notifyToolConnectionHealth } from "./tool-connection-health-notifications.js";
import { invalidateMembershipReadCache, invalidatePermissionGrantReadCache } from "./membership-read-cache.js";
import { invalidateCompanyStorageRouterCache } from "../storage/company-storage-router.js";
import { notifyCompanyRetentionWork } from "./retention-work-notifications.js";
import { notifyToolReviewChange } from "./tool-review-work-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { agentObservabilityService } from "./agent-observability.js";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import type { Db } from "@paperclipai/db";
import { withDedicatedDbConnection } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { createAgentLifecycle, processAgentLifecycle } from "./agent-lifecycle.js";
import { requestRestorePointDeletion } from "./git-restore-point-ledger.js";
import {
  prepareCompanyStorageBackendDeletion,
  retainCompanyStorageBackendForDeletion,
  settleDeletedCompanyStorageBackend,
  StalePreparedCompanyStorageDeletionError,
} from "./company-storage-deletion.js";
import { requestCompanyStoredObjectDeletion } from "./tool-access/connections/stored-object-deletion.js";
import { queueCompanyGoogleRevocations } from "./tool-access/connections/google-pending-revocation.js";
import { agentLifecycleCompanyDeletion } from "../modules/agent-lifecycle/company-deletion.js";
import { executionAdmissionCompanyDeletion } from "../modules/execution-admission/company-deletion.js";
import {
  companies,
  agents,
  companyLogos,
  assets,
  agentApiKeys,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  issues,
  issueComments,
  projects,
  executionWorkspaces,
  goals,
  heartbeatRuns,
  runIdentityContexts,
  heartbeatRunEvents,
  costEvents,
  decisionInvocations,
  financeEvents,
  budgetPolicies,
  budgetIncidents,
  issueReadStates,
  approvalComments,
  approvals,
  activityLog,
  companySecrets,
  joinRequests,
  invites,
  principalPermissionGrants,
  companyMemberships,
  companySkills,
  cases,
  documents,
  routineRuns,
  routineTriggers,
  routineRevisions,
  routines,
} from "@paperclipai/db";

function isLateCompanyActivityForeignKey(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const failure = error as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
    if (failure.code === "23503" &&
      (failure.constraint_name ?? failure.constraint) === "activity_log_company_id_companies_id_fk") return true;
    error = failure.cause;
  }
  return false;
}

type CompanyTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function lockCompanyLifecycle(tx: CompanyTx, id: string, exclusive = false) {
  const key = `company-lifecycle:${id}`;
  await tx.execute(exclusive
    ? sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`
    : sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`);
}

async function sweepLateActivity(tx: CompanyTx, companyId: string) {
  await tx.delete(activityLog).where(eq(activityLog.companyId, companyId));
}

async function lockRunsAndSweepLateActivity(tx: CompanyTx, companyId: string) {
  const runs = await tx.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
    .where(eq(heartbeatRuns.companyId, companyId)).orderBy(heartbeatRuns.id).for("update");
  await sweepLateActivity(tx, companyId);
  return runs;
}

async function lockAgentsAndSweepLateActivity(tx: CompanyTx, companyId: string) {
  await tx.select({ id: agents.id }).from(agents)
    .where(eq(agents.companyId, companyId)).orderBy(agents.id).for("update");
  await sweepLateActivity(tx, companyId);
}

async function lockCompanyAndSweepLateActivity(tx: CompanyTx, companyId: string) {
  await tx.select({ id: companies.id }).from(companies)
    .where(eq(companies.id, companyId)).for("update");
  await sweepLateActivity(tx, companyId);
}

export function companyDeletionPending() {
  return conflict("Organization deletion has started. Retry deletion to finish removing the organization.", {
    code: "company_deletion_pending",
  });
}

export function assertCompanyDeletionNotPending(status: string) {
  if (status === "deleting") throw companyDeletionPending();
}

async function beginCompanyDeletion(db: Db, id: string, actorUserId?: string | null) {
  for (let attempt = 0; ; attempt += 1) {
    const prepared = await prepareCompanyStorageBackendDeletion(db, id);
    try {
      const { agentIds, publication } = await db.transaction(async (tx) => {
        const [company] = await tx.select({ status: companies.status }).from(companies)
          .where(eq(companies.id, id)).for("no key update");
        await retainCompanyStorageBackendForDeletion(tx as unknown as Db, id, prepared, { validateOnly: true });
        const pendingAgents = await tx.select({ id: agents.id }).from(agents)
          .where(and(eq(agents.companyId, id), notInArray(agents.lifecycleState, ["terminated", "rejected"])));
        const agentIds = pendingAgents.map((agent) => agent.id);
        if (!company || company.status === "deleting" || agentIds.length === 0) {
          return { agentIds, publication: null };
        }
        // Agent teardown can revoke credentials and remove resources in external plugins.
        // Keep that phase visible and retryable even if the final transaction rolls back.
        await tx.update(companies).set({ status: "deleting", updatedAt: new Date() })
          .where(eq(companies.id, id));
        const { publication } = await persistActivity(tx, {
          companyId: id,
          actorType: actorUserId ? "user" : "system",
          actorId: actorUserId ?? "company-deletion",
          action: "company.deletion_started",
          entityType: "company",
          entityId: id,
        });
        return { agentIds, publication };
      });
      if (publication) publishActivity(publication);
      return { prepared, agentIds };
    } catch (error) {
      if (error instanceof StalePreparedCompanyStorageDeletionError && attempt < 3) continue;
      throw error;
    }
  }
}

export async function deleteCompany(
  db: Db,
  id: string,
  actorUserId?: string | null,
  hooks: {
    beforeTermination?: (tx: CompanyTx) => Promise<void>;
    onRunsLocked?: (runs: Array<{ id: string; status: string }>) => void;
  } = {},
) {
  const tailscaleDeletion = createTailscaleCompanyDeletion();
  const deleted = await withDedicatedDbConnection(db, (lockDb) => lockDb.transaction(async (lockTx) => {
    await lockCompanyLifecycle(lockTx, id, true);
    const existing = await db.transaction(async (tx) => {
      const [company] = await tx.select({ id: companies.id }).from(companies)
        .where(eq(companies.id, id)).for("no key update");
      // Eligibility can reject here, while the agents and their credentials are intact.
      if (company) await hooks.beforeTermination?.(tx);
      return company;
    });
    if (!existing) return null;
    await preparePhotonCompanyDeletion(db, id, actorUserId);
    const preparation = await beginCompanyDeletion(db, id, actorUserId);
    let preparedStorage = preparation.prepared;
    try {
      const lifecycle = createAgentLifecycle(db);
      for (const agentId of preparation.agentIds) {
        await lifecycle.terminateAgent(agentId);
        await processAgentLifecycle(db, agentId);
      }
      let removed: typeof companies.$inferSelect | null = null;
      for (let prepAttempt = 0; ; prepAttempt += 1) {
        try {
          removed = await withAccountHomeSecretMutationLock(undefined, id, () => db.transaction(async (tx) => {
            // Exclude accounting writers before taking child locks. KEY SHARE must
            // remain compatible here: native writers can already hold a child row
            // while saving a company-scoped result, so FOR UPDATE now would deadlock
            // that save. Runs, agents and the company row are locked FOR UPDATE only
            // immediately before each is deleted, where the DELETE needs that
            // conflicting lock anyway; each lock is followed by a sweep of activity
            // entries that writers committed after the first sweep.
            const [existing] = await tx.select({ id: companies.id }).from(companies)
              .where(eq(companies.id, id)).for("no key update");
            if (!existing) return null;
            await retainCompanyStorageBackendForDeletion(
              tx as unknown as Db,
              id,
              preparedStorage,
            );
            await requestCompanyStoredObjectDeletion(tx as unknown as Db, id);
            await queueCompanyGoogleRevocations(tx as unknown as Db, id, "company_deleted");
            await mcpCompanyDeletion.deleteCompanyData(tx, id);
            await notifyExternalObjectRefresh(tx, id);
            await notifyIssueRecovery(tx, { companyId: id });
            await notifyChatCompanyConfiguration(tx, id);
            await chatCompanyDeletion.deleteCompanyData(tx, id);
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.localSkills, id);
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.routineSchedules);
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.secretProposalExpiry, id);
            await notifyToolReviewChange(tx, id);
            await agentObservabilityService(tx as unknown as Db).removeForCompanyDeletion(id);
            // Finance can reference costs and both can reference runs. Incidents
            // reference policies and approvals; delete these dependents first.
            await tx.delete(financeEvents).where(eq(financeEvents.companyId, id));
            await tx.delete(decisionInvocations).where(eq(decisionInvocations.companyId, id));
            await tx.delete(costEvents).where(eq(costEvents.companyId, id));
            await tx.delete(budgetIncidents).where(eq(budgetIncidents.companyId, id));
            await tx.delete(budgetPolicies).where(eq(budgetPolicies.companyId, id));
            // Cases retain task and agent references. Their dependent handoffs and
            // access sources cascade here before those task/agent records are removed.
            await tx.delete(cases).where(eq(cases.companyId, id));
            // Delete from child tables in dependency order
            const companyRunIds = await tx
              .select({ id: heartbeatRuns.id })
              .from(heartbeatRuns)
              .where(eq(heartbeatRuns.companyId, id));

            await tx.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.companyId, id));
            if (companyRunIds.length > 0) {
              await tx
                .delete(heartbeatRunEvents)
                .where(inArray(heartbeatRunEvents.runId, companyRunIds.map((run) => run.id)));
            }
            await tx.delete(agentTaskSessions).where(eq(agentTaskSessions.companyId, id));
            await tx.delete(activityLog).where(eq(activityLog.companyId, id));
            await tx.delete(runIdentityContexts).where(eq(runIdentityContexts.companyId, id));
            await notifyScheduledRetryCancellation(tx, { companyId: id });
            await notifyInstructionCommit(tx, { companyId: id });
            await notifyDirectoryCleanup(tx, { companyId: id });
            await notifyInstructionCollection(tx, { companyId: id });
            await notifyCancelledWorkspacePreservation(tx, { companyId: id });
            await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: id });
            await executionAdmissionCompanyDeletion.deleteCompanyData(tx, id);
            const lockedRuns = await lockRunsAndSweepLateActivity(tx, id);
            hooks.onRunsLocked?.(lockedRuns);
            await tx.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, id));
            await tx.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, id));
            await tx.delete(agentApiKeys).where(eq(agentApiKeys.companyId, id));
            await tx.delete(agentRuntimeState).where(eq(agentRuntimeState.companyId, id));
            // Match receipt completion and comment deletion: task before comment.
            await tx.select({ id: issues.id }).from(issues)
              .where(eq(issues.companyId, id)).orderBy(issues.id).for("no key update");
            await tx.delete(issueComments).where(eq(issueComments.companyId, id));
            await tx.delete(approvalComments).where(eq(approvalComments.companyId, id));
            await notifyCompanyRetentionWork(tx, id);
            await tx.delete(approvals).where(eq(approvals.companyId, id));
            await tailscaleDeletion.deleteCompanyData(tx, id);
            await tx.delete(companySecrets).where(eq(companySecrets.companyId, id));
            await tx.delete(joinRequests).where(eq(joinRequests.companyId, id));
            await tx.delete(invites).where(eq(invites.companyId, id));
            await tx.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, id));
            await tx.delete(companyMemberships).where(eq(companyMemberships.companyId, id));
            await tx.delete(companySkills).where(eq(companySkills.companyId, id));
            await tx.delete(routineRuns).where(eq(routineRuns.companyId, id));
            await tx.delete(routineTriggers).where(eq(routineTriggers.companyId, id));
            await tx.delete(routineRevisions).where(eq(routineRevisions.companyId, id));
            await tx.delete(routines).where(eq(routines.companyId, id));
            await tx.delete(issueReadStates).where(eq(issueReadStates.companyId, id));
            await tx.delete(documents).where(eq(documents.companyId, id));
            await tx.delete(issues).where(eq(issues.companyId, id));
            await tx.delete(companyLogos).where(eq(companyLogos.companyId, id));
            await tx.delete(assets).where(eq(assets.companyId, id));
            await tx.delete(goals).where(eq(goals.companyId, id));
            await requestRestorePointDeletion(tx, { companyId: id });
            await settleDeletedCompanyStorageBackend(tx as unknown as Db, id);
            await tx.delete(executionWorkspaces).where(eq(executionWorkspaces.companyId, id));
            await tx.delete(projects).where(eq(projects.companyId, id));
            await lockAgentsAndSweepLateActivity(tx, id);
            await agentLifecycleCompanyDeletion.deleteCompanyData(tx, id);
            await notifyToolConnectionHealth(tx, id);
            await lockCompanyAndSweepLateActivity(tx, id);
            // An authorized activity writer can finish after the earlier audit
            // cleanup: its FK KEY SHARE intentionally remains compatible with our
            // NO KEY UPDATE fence. Roll back only this final statement, not the
            // participants above (which may already have performed external cleanup).
            const removeCompanyRow = () => tx.transaction(nested => nested
              .delete(companies)
              .where(eq(companies.id, id))
              .returning());
            let rows: Awaited<ReturnType<typeof removeCompanyRow>>;
            try {
              rows = await removeCompanyRow();
            } catch (error) {
              if (!isLateCompanyActivityForeignKey(error)) throw error;
              // The savepoint has rolled back. READ COMMITTED sees the activity
              // that committed during deletion. Keep every FK and company boundary;
              // if another writer wins again, propagate that second real failure.
              await tx.delete(activityLog).where(eq(activityLog.companyId, id));
              rows = await removeCompanyRow();
            }
            return rows[0] ?? null;
          }));
          break;
        } catch (err) {
          if (err instanceof StalePreparedCompanyStorageDeletionError && prepAttempt < 3) {
            preparedStorage = await prepareCompanyStorageBackendDeletion(db, id);
            continue;
          }
          throw err;
        }
      }
      return removed;
    } catch (error) {
      logger.warn({ err: error, companyId: id }, "Could not finish organization deletion");
      throw error;
    }
  }));
  invalidateMembershipReadCache(db, { companyId: id });
  invalidatePermissionGrantReadCache(db, { companyId: id });
  invalidateCompanyStorageRouterCache(id);
  await tailscaleDeletion.stopNetworks();
  return deleted;
}
