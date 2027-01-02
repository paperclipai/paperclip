import { lstat, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { initializeCompanySkills } from "./company-skills.js";
import { notifyMuseContactVerification } from "../modules/external-agents/index.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyGitHubCompanyChange } from "./github-connection-notifications.js";
import { notifyChatInboundWakeNotices } from "./chat-inbound-wake-notice-notifications.js";
import { notifyCompanyRetentionWork } from "./retention-work-notifications.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { isRunnerApiResponseAsset } from "./asset-content-access.js";
import { assertCompanyDeletionNotPending, companyDeletionPending, deleteCompany, lockCompanyLifecycle } from "./company-deletion.js";
import { fenceActiveCompanyAgentStopsInTransaction } from "./agent-lifecycle.js";
import { publishAccountingActivities } from "./accounting-transaction.js";
import { budgetServiceInTransaction, type BudgetServiceHooks } from "./budgets.js";
import { and, count, eq, gte, inArray, isNull, lt, notInArray, sql } from "drizzle-orm";
import { withDedicatedDbConnection, type Db } from "@paperclipai/db";
import {
  companies,
  companyLogos,
  assets,
  agents,
  agentWakeupRequests,
  issues,
  heartbeatRuns,
  costEvents,
} from "@paperclipai/db";
import { conflict, notFound, unprocessable } from "../errors.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { notifyCloudOfPrimaryCompanyLifecycleChange } from "./cloud-lifecycle-sync.js";
import {
  MAX_ISSUE_PREFIX_ATTEMPTS,
  deriveIssuePrefixBase,
  isIssuePrefixConflict,
  issuePrefixSuffixForAttempt,
  pickAvailableIssuePrefix,
  rekeyCompanyIssueIdentifiers,
} from "./issue-prefix.js";
import { environmentService } from "./environments.js";
import { logActivity, type ActivityPublication } from "./activity-log.js";
import { builtInAgentService } from "./built-in-agents.js";
import type { Company } from "@paperclipai/shared";
import { heartbeatService } from "./heartbeat.js";
import { loadConfig } from "../config.js";
import { resolveDefaultAgentWorkspaceDir, resolvePaperclipInstanceRoot } from "../home-paths.js";
import { resolveRunLogBasePath } from "./run-log-store.js";
import { logger } from "../middleware/logger.js";

export type FileCleanupStatus = "not_requested" | "succeeded" | "failed";

function companyRunIsPending(run: { status: string }): boolean {
  return run.status === "scheduled_retry" || run.status === "queued" || run.status === "running";
}

const SAFE_PATH_SEGMENT = /^[a-zA-Z0-9_-]+$/;

const runCleanup = promisify(execFile);
const MANAGED_CLEANUP_SCRIPT = `
const fs = require("node:fs/promises");
(async () => {
  const [expectedDev, expectedIno, ...segments] = process.argv.slice(1);
  const root = await fs.lstat(".", { bigint: true });
  if (String(root.dev) !== expectedDev || String(root.ino) !== expectedIno) {
    throw new Error("Managed cleanup root changed");
  }
  for (const segment of segments.slice(0, -1)) {
    const before = await fs.lstat(segment, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink()) {
      throw new Error("Unsafe managed cleanup parent");
    }
    process.chdir(segment);
    const after = await fs.lstat(".", { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error("Managed cleanup parent changed");
    }
  }
  await fs.rm(segments.at(-1), { recursive: true, force: true });
})().catch(error => {
  if (error.code !== "ENOENT") {
    console.error(error.message);
    process.exitCode = 1;
  }
});
`;

async function removeManagedCleanupTarget(instanceRoot: string, target: string): Promise<void> {
  const relative = path.relative(instanceRoot, target);
  const insideInstance = relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  const base = insideInstance ? instanceRoot : path.dirname(path.dirname(target));
  const segments = path.relative(base, target).split(path.sep);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Invalid managed cleanup path");
  }
  let canonicalBase: string;
  try {
    canonicalBase = await realpath(base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const identity = await lstat(canonicalBase, { bigint: true });
  try {
    await runCleanup(process.execPath, ["-e", MANAGED_CLEANUP_SCRIPT, String(identity.dev), String(identity.ino), ...segments], {
      cwd: canonicalBase,
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`Managed-file cleanup failed for ${target}: ${stderr || "cleanup worker failed"}`);
  }
}

async function removeCompanyManagedFiles(companyId: string, agentIds: string[]): Promise<void> {
  if (!SAFE_PATH_SEGMENT.test(companyId)) {
    throw new Error("Invalid company id for managed-file cleanup");
  }

  if (agentIds.some((id) => !SAFE_PATH_SEGMENT.test(id))) {
    throw new Error("Invalid agent id for managed-file cleanup");
  }

  const instanceRoot = resolvePaperclipInstanceRoot();
  const config = loadConfig();
  const targets = [
    ...agentIds.map(resolveDefaultAgentWorkspaceDir),
    path.resolve(instanceRoot, "companies", companyId),
    path.resolve(instanceRoot, "projects", companyId),
    path.resolve(instanceRoot, "skills", companyId),
    path.resolve(resolveRunLogBasePath(), companyId),
  ];
  if (config.storageProvider === "local_disk") {
    targets.push(path.resolve(config.storageLocalDiskBaseDir, companyId));
  }

  const results: PromiseSettledResult<void>[] = [];
  for (let offset = 0; offset < targets.length; offset += 4) {
    results.push(...await Promise.allSettled(
      targets.slice(offset, offset + 4).map((target) => removeManagedCleanupTarget(instanceRoot, target)),
    ));
  }
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface CompanyActivityActor {
  actorType: "user" | "agent" | "system" | "plugin";
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
}

const SYSTEM_COMPANY_ACTOR: CompanyActivityActor = {
  actorType: "system",
  actorId: "system",
  agentId: null,
  runId: null,
};

export function companyService(
  db: Db,
  options: BudgetServiceHooks & {
    removeManagedFiles?: (companyId: string, agentIds: string[]) => Promise<void>;
    waitForRunExecutionDrain?: (runId: string) => Promise<void>;
  } = {},
) {
  const environmentsSvc = environmentService(db);
  const builtInAgents = builtInAgentService(db);

  type CompanyTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

  async function getCompanyFileDeletionRunIds(tx: CompanyTx, id: string) {
    const company = await tx
      .select({ status: companies.status })
      .from(companies)
      .where(eq(companies.id, id))
      .for("no key update")
      .then((rows) => rows[0] ?? null);
    if (!company) return null;
    if (company.status !== "archived" && company.status !== "deleting") {
      throw conflict("Archive the company before deleting managed files");
    }

    const runRows = await tx
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.companyId, id));
    if (runRows.some(companyRunIsPending)) {
      throw conflict("Wait for company runs to finish before deleting managed files");
    }
    return runRows.map((run) => run.id);
  }

  async function applyArchiveCascadeInTx(tx: CompanyTx, id: string) {
    const [agentCount] = await tx.select({ value: count() }).from(agents).where(and(eq(agents.companyId, id), notInArray(agents.status, ["paused", "terminated", "pending_approval"])));

    const [runCount] = await tx
      .select({ value: count() })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, id),
        inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
      ));

    await notifyChatInboundWakeNotices(tx, { companyId: id });
    await tx
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        error: "Cancelled because the company was archived",
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(
        eq(agentWakeupRequests.companyId, id),
        inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution", "claimed"]),
        isNull(agentWakeupRequests.runId),
      ));

    return { agentsPauseRequested: agentCount.value, runsCancellationRequested: runCount.value };
  }

  async function finalizeArchive(
    id: string,
    actor: CompanyActivityActor,
    cascade: { agentsPauseRequested: number; runsCancellationRequested: number },
  ) {
    // The committed company status blocks dispatch immediately. Lifecycle
    // projection owns provider termination, including paused agents with work.
    await logActivity(db, {
      companyId: id,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId ?? null,
      runId: actor.runId ?? null,
      action: "company.archived",
      entityType: "company",
      entityId: id,
      details: {
        agentsPauseRequested: cascade.agentsPauseRequested,
        runsCancellationRequested: cascade.runsCancellationRequested,
      },
    });
  }

  const companySelection = {
    id: companies.id,
    name: companies.name,
    description: companies.description,
    status: companies.status,
    pauseReason: companies.pauseReason,
    pausedAt: companies.pausedAt,
    stopReason: companies.stopReason,
    stoppedAt: companies.stoppedAt,
    aiBillingPolicy: companies.aiBillingPolicy,
    issuePrefix: companies.issuePrefix,
    issueCounter: companies.issueCounter,
    budgetMonthlyCents: companies.budgetMonthlyCents,
    defaultResponsibleUserId: companies.defaultResponsibleUserId,
    defaultDecisionOwnerUserId: companies.defaultDecisionOwnerUserId,
    budgetOwnerUserId: companies.budgetOwnerUserId,
    requireBoardApprovalForNewAgents: companies.requireBoardApprovalForNewAgents,
    interactionResolverGovernance: companies.interactionResolverGovernance,
    feedbackDataSharingEnabled: companies.feedbackDataSharingEnabled,
    feedbackDataSharingConsentAt: companies.feedbackDataSharingConsentAt,
    feedbackDataSharingConsentByUserId: companies.feedbackDataSharingConsentByUserId,
    feedbackDataSharingTermsVersion: companies.feedbackDataSharingTermsVersion,
    logoAssetId: companyLogos.assetId,
    createdAt: companies.createdAt,
    updatedAt: companies.updatedAt,
  };

  function enrichCompany<
    T extends { logoAssetId: string | null; status: string; pauseReason: string | null; spentMonthlyCents: number },
  >(company: T) {
    return {
      ...company,
      status: company.status as Company["status"],
      pauseReason: company.pauseReason as Company["pauseReason"],
      spentMonthlyCents: Number(company.spentMonthlyCents ?? 0),
      logoUrl: company.logoAssetId ? `/api/assets/${company.logoAssetId}/content` : null,
    };
  }

  function currentUtcMonthWindow(now = new Date()) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    return {
      start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
      end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
    };
  }

  function getCompanyQuery(database: Pick<Db, "select">) {
    const { start, end } = currentUtcMonthWindow();
    return database
      .select({
        ...companySelection,
        spentMonthlyCents: sql<number>`(
          select coalesce(sum(${costEvents.costCents}), 0)::double precision
          from ${costEvents}
          where ${and(
            eq(costEvents.companyId, companies.id),
            gte(costEvents.occurredAt, start),
            lt(costEvents.occurredAt, end),
          )}
        )`,
      })
      .from(companies)
      .leftJoin(companyLogos, eq(companyLogos.companyId, companies.id));
  }

  /**
   * Decides whether a rename must move the company onto a new issue prefix, and
   * returns the exact prefix pair to re-key.
   *
   * Self-hosted companies pick their prefix from the name at creation and keep
   * it, so a rename leaves the prefix alone. On a hosted/managed instance the
   * company is provisioned for the operator, so the name is the only prefix
   * source the operator ever chose — a rename re-derives it. Returns null when
   * the current prefix is already correct or when the suffix space is
   * exhausted.
   */
  async function resolveRenamedIssuePrefix(
    tx: CompanyTx,
    companyId: string,
    companyPatch: Partial<typeof companies.$inferInsert>,
  ): Promise<{ fromPrefix: string; toPrefix: string } | null> {
    // Only patch and environment facts gate the lock. Every comparison against
    // the company's own name or prefix happens below, under the lock.
    // An explicit prefix in the patch is the caller's decision; never override it.
    if (companyPatch.issuePrefix !== undefined) return null;
    const nextName = companyPatch.name;
    if (typeof nextName !== "string" || nextName.trim().length === 0) return null;
    if (!isCloudManagedInstance()) return null;

    // Lock the company row before comparing anything against it. Two concurrent
    // updates would otherwise each decide from the row they read before either
    // committed, and both ways of getting that wrong end with a company whose
    // prefix disagrees with its own identifiers:
    //
    //   - Two renames: the second re-keys from the prefix it read, finds the
    //     identifiers the first already moved, and leaves them on the first
    //     rename's prefix while the row carries the second one's.
    //   - A rename plus a stale form that resubmits the original name: the
    //     second sees a name equal to the one it read, skips re-derivation, and
    //     restores the old name on top of the first rename's prefix.
    //
    // Reading the row under the lock makes the second transaction decide from
    // what the first actually committed. Only a managed instance takes this
    // lock, and only for an update that carries a name.
    const locked = await tx
      .select({ name: companies.name, issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!locked || nextName === locked.name) return null;

    const nextBase = deriveIssuePrefixBase(nextName);
    // A rename that keeps the same base keeps the current prefix, including
    // any disambiguating suffix it was allocated.
    if (nextBase === deriveIssuePrefixBase(locked.name)) return null;
    if (nextBase === locked.issuePrefix) return null;

    const candidate = await pickAvailableIssuePrefix(tx, nextBase);
    if (!candidate || candidate === locked.issuePrefix) return null;
    return { fromPrefix: locked.issuePrefix, toPrefix: candidate };
  }

  async function createCompanyWithUniquePrefix(data: typeof companies.$inferInsert) {
    const base = deriveIssuePrefixBase(data.name);
    let suffix = 1;
    while (suffix <= MAX_ISSUE_PREFIX_ATTEMPTS) {
      const candidate = `${base}${issuePrefixSuffixForAttempt(suffix)}`;
      try {
        return await db.transaction(async tx => {
          const [created] = await tx.insert(companies).values({ ...data, issuePrefix: candidate }).returning();
          await initializeCompanySkills(tx, created!.id);
          return created!;
        });
      } catch (error) {
        if (!isIssuePrefixConflict(error)) throw error;
      }
      suffix += 1;
    }
    throw new Error("Unable to allocate unique issue prefix");
  }

  return {
    // The company reads below are pure selects, so they replay after a
    // dropped pooled socket (for example `write EPIPE`) instead of failing.
    list: async () => {
      const rows = await retryIdempotentDatabaseOperation(() => getCompanyQuery(db));
      return rows.map((row) => enrichCompany(row));
    },

    listByIds: async (ids: readonly string[]) => {
      const uniqueIds = [...new Set(ids.filter((id) => UUID_RE.test(id)))];
      if (uniqueIds.length === 0) return [];
      const rows = await retryIdempotentDatabaseOperation(() =>
        getCompanyQuery(db).where(inArray(companies.id, uniqueIds)));
      return rows.map((row) => enrichCompany(row));
    },

    getById: async (id: string) => {
      // Non-UUID refs previously reached the uuid-typed query and threw a
      // DrizzleQueryError ("invalid input syntax for type uuid"), surfacing
      // as HTTP 500 from GET /api/companies/:companyId. Treat them as
      // not-found so the route returns 404.
      if (!UUID_RE.test(id)) return null;
      const row = await retryIdempotentDatabaseOperation(() => getCompanyQuery(db)
        .where(eq(companies.id, id))
        .then((rows) => rows[0] ?? null));
      if (!row) return null;
      return enrichCompany(row);
    },

    create: async (data: typeof companies.$inferInsert) => {
      const created = await createCompanyWithUniquePrefix(data);
      await environmentsSvc.ensureLocalEnvironment(created.id);
      await builtInAgents.autoProvisionBundledAgents(created.id);
      const row = await getCompanyQuery(db)
        .where(eq(companies.id, created.id))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Company not found after creation");
      return enrichCompany(row);
    },

    update: async (
      id: string,
      data: Partial<typeof companies.$inferInsert> & { logoAssetId?: string | null },
      actor: CompanyActivityActor = SYSTEM_COMPANY_ACTOR,
      /** Set when the caller was not checked for the archive role. The status is read again under the row lock. */
      options: { refuseStatusChangeIfArchived?: boolean } = {},
    ) => {
      const budgetPublications: ActivityPublication[] = [];
      const result = await withDedicatedDbConnection(db, (connection) => connection.transaction(async (tx) => {
        if (data.status !== undefined || data.budgetMonthlyCents !== undefined) {
          await lockCompanyLifecycle(tx, id);
          await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, id)).for("no key update");
        }
        const existing = await tx
          .select({
            id: companies.id,
            status: companies.status,
            logoAssetId: companyLogos.assetId,
          })
          .from(companies)
          .leftJoin(companyLogos, eq(companyLogos.companyId, companies.id))
          .where(eq(companies.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;
        if (data.status !== undefined) assertCompanyDeletionNotPending(existing.status);
        if (options.refuseStatusChangeIfArchived && data.status !== undefined && existing.status === "archived") {
          throw conflict("This organization was archived. Reload and try again.", { code: "company_archived" });
        }

        const { logoAssetId, ...companyPatch } = data;
        const willReactivate = existing.status !== "active" && companyPatch.status === "active";
        const willArchive = existing.status !== "archived" && companyPatch.status === "archived";

        if (logoAssetId !== undefined && logoAssetId !== null) {
          const nextLogoAsset = await tx
            .select()
            .from(assets)
            .where(eq(assets.id, logoAssetId))
            .then((rows) => rows[0] ?? null);
          if (!nextLogoAsset) throw notFound("Logo asset not found");
          if (await isRunnerApiResponseAsset(tx, nextLogoAsset)) {
            throw unprocessable("API response snapshots cannot be company logos; upload a logo asset");
          }
          if (nextLogoAsset.companyId !== existing.id) {
            throw unprocessable("Logo asset must belong to the same company");
          }
          const normalizedLogoContentType = (nextLogoAsset.contentType || "").split(";")[0]!.trim().toLowerCase();
          const allowedLogoTypes = new Set([
            "image/png",
            "image/jpeg",
            "image/jpg",
            "image/webp",
            "image/gif",
            "image/svg+xml",
          ]);
          if (!allowedLogoTypes.has(normalizedLogoContentType)) {
            throw unprocessable(`Unsupported logo image content type: ${normalizedLogoContentType || "unknown"}`);
          }
        }

        const renamedPrefix = await resolveRenamedIssuePrefix(tx, id, companyPatch);

        if (companyPatch.status !== undefined && companyPatch.status !== existing.status) {
          if(willReactivate)await notifyMuseContactVerification(tx,{companyId:id});
          // A resumed company's tasks become eligible again without any task row changing.
          await notifyRunDispatch(tx, { companyId: id, everyTask: companyPatch.status === "active" });
          await notifyGitHubCompanyChange(tx, id);
          await notifyDeferredExecutionEligibility(tx, { companyId: id });
          if (companyPatch.status === "active") await promoteDeferredWorkIntents(tx, { companyId: id, trigger: "pause_lifted" });
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
          await notifyExternalObjectRefresh(tx, id);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.routineSchedules);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
          await notifyCompanyRetentionWork(tx, id);
          await notifyChatInboundWakeNotices(tx, { companyId: id });
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, id);
        }
        const updated = await tx
          .update(companies)
          .set({
            ...companyPatch,
            ...(renamedPrefix ? { issuePrefix: renamedPrefix.toPrefix } : {}),
            updatedAt: new Date(),
          })
          .where(eq(companies.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;

        let issuePrefixRederived: {
          previousIssuePrefix: string;
          issuePrefix: string;
          issuesRekeyed: number;
        } | null = null;
        if (renamedPrefix) {
          const rekeyed = await rekeyCompanyIssueIdentifiers(tx, {
            companyId: id,
            fromPrefix: renamedPrefix.fromPrefix,
            toPrefix: renamedPrefix.toPrefix,
          });
          issuePrefixRederived = {
            previousIssuePrefix: renamedPrefix.fromPrefix,
            issuePrefix: renamedPrefix.toPrefix,
            issuesRekeyed: rekeyed.issues,
          };
        }

        let agentsRestored = 0;
        if (willReactivate) {
          const restoredRows = await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, id), eq(agents.pauseReason, "company_archived")));
          agentsRestored = restoredRows.length;
        }

        const archiveCascade = willArchive ? await applyArchiveCascadeInTx(tx, id) : null;
        if (companyPatch.status !== existing.status && (companyPatch.status === "paused" || companyPatch.status === "archived")) {
          await fenceActiveCompanyAgentStopsInTransaction(tx as unknown as Db, id, companyPatch.status);
        }

        if (logoAssetId === null) {
          await tx.delete(companyLogos).where(eq(companyLogos.companyId, id));
        } else if (logoAssetId !== undefined) {
          await tx
            .insert(companyLogos)
            .values({
              companyId: id,
              assetId: logoAssetId,
            })
            .onConflictDoUpdate({
              target: companyLogos.companyId,
              set: {
                assetId: logoAssetId,
                updatedAt: new Date(),
              },
            });
        }

        if (logoAssetId !== undefined && existing.logoAssetId && existing.logoAssetId !== logoAssetId) {
          await tx.delete(assets).where(eq(assets.id, existing.logoAssetId));
        }

        if (data.budgetMonthlyCents !== undefined) {
          await budgetServiceInTransaction(tx as unknown as Db, budgetPublications).upsertPolicy(id, {
            scopeType: "company", scopeId: id, amount: data.budgetMonthlyCents, isActive: data.budgetMonthlyCents > 0, windowKind: "calendar_month_utc",
          }, actor.actorType === "user" ? actor.actorId : null);
        }
        const row = await getCompanyQuery(tx)
          .where(eq(companies.id, id))
          .then((rows) => rows[0] ?? null);
        if (!row) return null;

        const shouldLogReactivation = willReactivate &&
          (existing.status === "archived" || agentsRestored > 0);

        return {
          company: enrichCompany(row),
          reactivated: shouldLogReactivation ? { agentsRestored } : null,
          archiveCascade,
          unarchived: willReactivate && existing.status === "archived",
          issuePrefixRederived,
        };
      }));
      if (!result) return null;
      publishAccountingActivities(id, budgetPublications);
      // Post-commit, fire-and-forget, and BEFORE any finalization that
      // could throw: a Cloud-pinned primary company that crossed the
      // archived boundary (either direction) rings the harness so the
      // stack itself can converge. The status transaction has already
      // committed, so a later cascade or activity-log failure must not
      // leave Cloud unaware of a company that is in fact archived.
      if (result.archiveCascade || result.unarchived) {
        void notifyCloudOfPrimaryCompanyLifecycleChange(id);
      }
      if (result.issuePrefixRederived) {
        await logActivity(db, {
          companyId: id,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId ?? null,
          runId: actor.runId ?? null,
          action: "company.updated",
          entityType: "company",
          entityId: id,
          details: {
            source: "company_rename",
            reason: "issue_prefix_rederived",
            ...result.issuePrefixRederived,
          },
        });
      }
      if (result.reactivated) {
        await logActivity(db, {
          companyId: id,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId ?? null,
          runId: actor.runId ?? null,
          action: "company.reactivated",
          entityType: "company",
          entityId: id,
          details: { agentsRestored: result.reactivated.agentsRestored },
        });
      }
      if (result.archiveCascade) {
        await finalizeArchive(id, actor, result.archiveCascade);
      }
      return result.company;
    },

    archive: async (id: string, actor: CompanyActivityActor = SYSTEM_COMPANY_ACTOR) => {
      const result = await withDedicatedDbConnection(db, (connection) => connection.transaction(async (tx) => {
        await lockCompanyLifecycle(tx, id);
        const existing = await tx
          .select({ status: companies.status })
          .from(companies)
          .where(eq(companies.id, id))
          .for("no key update")
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;

        assertCompanyDeletionNotPending(existing.status);
        const wasAlreadyArchived = existing.status === "archived";

        if (!wasAlreadyArchived) {
          await notifyRunDispatch(tx, { companyId: id });
          await notifyGitHubCompanyChange(tx, id);
          await notifyDeferredExecutionEligibility(tx, { companyId: id });
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
          await notifyExternalObjectRefresh(tx, id);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.routineSchedules);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
          await notifyCompanyRetentionWork(tx, id);
          await notifyChatInboundWakeNotices(tx, { companyId: id });
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, id);
          await tx
            .update(companies)
            .set({ status: "archived", updatedAt: new Date() })
            .where(eq(companies.id, id));
        }

        const cascade = wasAlreadyArchived ? null : await applyArchiveCascadeInTx(tx, id);
        if (!wasAlreadyArchived) await fenceActiveCompanyAgentStopsInTransaction(tx as unknown as Db, id, "archived");

        const row = await getCompanyQuery(tx)
          .where(eq(companies.id, id))
          .then((rows) => rows[0] ?? null);
        if (!row) return null;
        return {
          company: enrichCompany(row),
          cascade,
        };
      }));
      if (!result) return null;

      // Same doorbell rule as update(): the archive is committed, so ring
      // before finalization, which can throw without undoing it.
      if (result.cascade) {
        void notifyCloudOfPrimaryCompanyLifecycleChange(id);
        await finalizeArchive(id, actor, result.cascade);
      }

      return result.company;
    },

    remove: async (id: string, removeOptions: { deleteFiles?: boolean; actorUserId?: string | null } = {}) => {
      const waitForDrain = removeOptions.deleteFiles
        ? options.waitForRunExecutionDrain ?? heartbeatService(db).waitForRunExecutionDrain
        : undefined;
      if (waitForDrain) {
        const runIds = await db.transaction((tx) => getCompanyFileDeletionRunIds(tx, id));
        if (!runIds) return null;
        for (const runId of runIds) {
          await waitForDrain(runId);
        }
      }

      let agentIds: string[] = [];
      let remainingRuns: Array<{ id: string; status: string }> = [];
      const company = await deleteCompany(db, id, removeOptions.actorUserId, removeOptions.deleteFiles ? {
        beforeTermination: async (tx) => {
          await getCompanyFileDeletionRunIds(tx, id);
          agentIds = (await tx.select({ id: agents.id }).from(agents)
            .where(eq(agents.companyId, id))).map((agent) => agent.id);
        },
        onRunsLocked: (runs) => { remainingRuns = runs; },
      } : undefined).catch(async (error) => {
        const [remaining] = await db.select({ status: companies.status }).from(companies).where(eq(companies.id, id));
        if (remaining?.status === "deleting") {
          throw Object.assign(companyDeletionPending(), { cause: error });
        }
        throw error;
      });
      if (!company) return null;

      let fileCleanup: FileCleanupStatus = "not_requested";
      if (waitForDrain) {
        try {
          // Activity discovered during termination can prevent file cleanup
          // without leaving the company half-deleted.
          if (remainingRuns.some(companyRunIsPending)) {
            throw new Error("Company runs were still pending during deletion");
          }
          for (const run of remainingRuns) {
            await waitForDrain(run.id);
          }
          await (options.removeManagedFiles ?? removeCompanyManagedFiles)(id, agentIds);
          fileCleanup = "succeeded";
        } catch (err) {
          fileCleanup = "failed";
          logger.warn({ err, companyId: id }, "company deleted but managed-file cleanup failed");
        }
      }

      return { ...company, fileCleanup };
    },

    stats: () =>
      Promise.all([
        db
          .select({ companyId: agents.companyId, count: count() })
          .from(agents)
          .groupBy(agents.companyId),
        db
          .select({ companyId: issues.companyId, count: count() })
          .from(issues)
          .groupBy(issues.companyId),
      ]).then(([agentRows, issueRows]) => {
        const result: Record<string, { agentCount: number; issueCount: number }> = {};
        for (const row of agentRows) {
          result[row.companyId] = { agentCount: row.count, issueCount: 0 };
        }
        for (const row of issueRows) {
          if (result[row.companyId]) {
            result[row.companyId].issueCount = row.count;
          } else {
            result[row.companyId] = { agentCount: 0, issueCount: row.count };
          }
        }
        return result;
      }),
  };
}
