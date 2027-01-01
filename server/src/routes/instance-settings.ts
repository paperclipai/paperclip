import type { IdleDeadlineOwners } from "../services/idle-deadline-types.js";
import { verifiedCloudControlClaims, verifiedIdleCapabilities } from "../middleware/cloud-control.js";
import { trackIdleWork } from "../services/task-admission.js";
import { Router, type Request, type RequestHandler } from "express";
import { companies, type Db } from "@paperclipai/db";
import {
  type InstanceExperimentalSettingsWithManaged,
  patchInstanceSettingsSchema,
  patchInstanceExperimentalSettingsSchema,
  patchInstanceGeneralSettingsSchema,
  startTaskDrainRequestSchema,
} from "@paperclipai/shared";
import { conflict, forbidden } from "../errors.js";
import { assertAgentsReadyForEnvironmentChange } from "../services/plugin-environment-driver.js";
import {
  cloudTenantPrimaryCompanyId,
  getCloudStackContext,
  isCloudManagedInstance,
} from "../services/cloud-instance.js";
import { getHiddenSettings, hasExperimentalFeatureGrant } from "../services/settings-visibility.js";
import { prepareLiveManagedInstanceConfig } from "../services/managed-config.js";
import { readIdleSleepSafety } from "../services/idle-sleep-safety.js";
import { readIdleLocalWork } from "../services/idle-local-work.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { validate } from "../middleware/validate.js";
import { logger } from "../middleware/logger.js";
import {
  companyService,
  heartbeatService,
  instanceSettingsService,
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "../services/index.js";
import { listAgentCompanies } from "../services/agent-companies.js";
import { environmentService } from "../services/environments.js";
import { assertEnvironmentSelectionForCompany } from "./environment-selection.js";
import { assertBoard, assertBoardOrgAccess, getActorInfo } from "./authz.js";

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a)
      && Array.isArray(b)
      && a.length === b.length
      && a.every((value, i) => sameJsonValue(value, b[i]))
    );
  }
  const aKeys = Object.keys(a);
  const bKeys = new Set(Object.keys(b));
  return aKeys.length === bKeys.size && aKeys.every((key) =>
    bKeys.has(key) && sameJsonValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

/**
 * Floor writes to operator-hidden settings. Same-value writes pass so clients
 * that echo a full GET response keep working (the executionMode precedent);
 * only a write that would actually change a hidden setting is rejected.
 */
async function assertNoHiddenSettingChanges(
  body: Record<string, unknown>,
  getCurrent: () => Promise<object>,
  isHiddenField: (field: string) => boolean,
) {
  const hiddenKeys = Object.keys(body).filter(isHiddenField);
  if (hiddenKeys.length === 0) return;
  const current = (await getCurrent()) as Record<string, unknown>;
  for (const key of hiddenKeys) {
    if (sameJsonValue(body[key], current[key])) continue;
    throw forbidden(`${key} is managed by the hosting operator on this instance`, {
      code: "settings_operator_managed",
    });
  }
}

/**
 * Publish activity events for an already-committed mutation. The audit row
 * exists in the database no matter what happens here, so a publish failure
 * must not turn into a route error: that would report the mutation as
 * failed to the caller when it in fact succeeded. Log and swallow instead.
 */
function publishActivitiesBestEffort(publications: ActivityPublication[], action: string) {
  for (const publication of publications) {
    try {
      publishActivity(publication);
    } catch (err) {
      logger.error({ err, action, companyId: publication.companyId }, "failed to publish activity event");
    }
  }
}

function assertCanManageInstanceSettings(req: Request) {
  assertBoard(req);
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return;
  }
  throw forbidden("Instance admin access required");
}

function experimentalForViewer(req: Request, settings: InstanceExperimentalSettingsWithManaged) {
  if (hasExperimentalFeatureGrant(req.actor, "enableThreeColumnDecisionInbox")) return { ...settings, canUseThreeColumnDecisionInbox: true };
  if (!settings.enableThreeColumnDecisionInbox) return settings;
  return { ...settings, enableThreeColumnDecisionInbox: false };
}

function assertCanManageExperimentalSettings(req: Request) {
  if (
    req.actor.type === "board"
    && req.actor.source === "cloud_tenant"
    && req.actor.canManageExperimentalSettings
  ) {
    return;
  }
  assertCanManageInstanceSettings(req);
}

// A task-drain start or stop reads the live drain state, writes an audit
// transaction, and only then mutates the process-local drain state. The
// audit write is an async gap: two overlapping requests can commit their
// transactions in one order but reach the in-memory mutation in the other
// order, so a stale transition would win, the audit log would not match the
// live state, and the response for the newer request would not match what
// actually ended up live. Run each request's whole read-audit-apply
// sequence through this queue so overlapping requests execute one at a
// time, in the order they enter it: audit order and apply order then always
// agree, and each response reports exactly the state its own request
// produced.
let taskDrainTransitionQueue: Promise<void> = Promise.resolve();

function withTaskDrainTransition<T>(run: () => Promise<T>): Promise<T> {
  const turn = trackIdleWork(taskDrainTransitionQueue.then(run));
  // Normalize to a settled void promise for the next caller in line, so a
  // rejected transition (a failed audit write, for example) cannot wedge
  // every later transition behind it.
  taskDrainTransitionQueue = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

let managedConfigTransitionQueue: Promise<void> = Promise.resolve();

function withManagedConfigTransition<T>(run: () => Promise<T>): Promise<T> {
  const turn = trackIdleWork(managedConfigTransitionQueue.then(run));
  managedConfigTransitionQueue = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

export function instanceSettingsRoutes(
  db: Db,
  pluginWorkers?: PluginWorkerManager,
  prepareIdleDatabaseBackup?: () => Promise<boolean>,
  deadlineOwners?: IdleDeadlineOwners,
  prepareIdlePluginLifecycle?: (input: { canRetire: () => boolean }) => Promise<"none" | "present" | "unknown">,
) {
  const router = Router();
  const svc = instanceSettingsService(db);
  const environments = environmentService(db);
  const heartbeat = heartbeatService(db, { pluginWorkerManager: pluginWorkers });

  router.get("/instance/settings", async (req, res) => {
    assertBoardOrgAccess(req);
    const settings = await svc.get();
    res.set("Cache-Control", "private, no-store");
    res.json({ ...settings, experimental: experimentalForViewer(req, settings.experimental) });
  });

  router.patch(
    "/instance/settings",
    validate(patchInstanceSettingsSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      if (Object.prototype.hasOwnProperty.call(req.body, "defaultEnvironmentId")) {
        await assertEnvironmentSelectionForCompany(
          environments,
          "instance",
          typeof req.body.defaultEnvironmentId === "string" ? req.body.defaultEnvironmentId : null,
        );
        const previousId = (await svc.get()).defaultEnvironmentId;
        const environmentById = async (id: unknown) => typeof id === "string" ? environments.getById(id) : null;
        await assertAgentsReadyForEnvironmentChange(db, await environmentById(previousId), await environmentById(req.body.defaultEnvironmentId),
          { inheritsDefault: true });
      }
      // An explicit default write is an ordinary set value: boot only fills an
      // unset, local or dangling default (`fillUnsetInstanceDefault`), and the
      // lock it takes on this row means it never overwrites a concurrent write.
      const updated = await svc.update(req.body);
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      await Promise.all(
        companyIds.map((companyId) =>
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "instance.settings.updated",
            entityType: "instance_settings",
            entityId: updated.id,
            details: {
              defaultEnvironmentId: updated.defaultEnvironmentId,
              changedKeys: Object.keys(req.body).sort(),
            },
          }),
        ),
      );
      res.json({ ...updated, experimental: experimentalForViewer(req, updated.experimental) });
    },
  );

  router.get("/instance/settings/general", async (req, res) => {
    // General settings (e.g. feedbackDataSharingPreference) are readable by any
    // authenticated org member or instance admin. Only PATCH requires instance-admin.
    assertBoardOrgAccess(req);
    res.json(await svc.getGeneral());
  });

  router.patch(
    "/instance/settings/general",
    validate(patchInstanceGeneralSettingsSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      // Floor: on cloud-managed instances the execution mode is pinned by the
      // platform (the execution-policy bootstrap writes it at boot). No
      // instance admin — including a computed owner-admin — may change it: a
      // forced provider switch would strand runs on a provider the platform
      // never provisioned. Same-value writes pass so settings forms that echo
      // the full general-settings object keep working. Absent and "any" both
      // mean unrestricted, so they compare equal.
      if (
        isCloudManagedInstance() &&
        Object.prototype.hasOwnProperty.call(req.body, "executionMode")
      ) {
        const current = await svc.getGeneral();
        if ((req.body.executionMode ?? "any") !== (current.executionMode ?? "any")) {
          throw forbidden("executionMode is platform-managed on cloud-managed instances", {
            code: "execution_mode_platform_managed",
          });
        }
      }
      const hidden = getHiddenSettings();
      await assertNoHiddenSettingChanges(
        req.body,
        () => svc.getGeneral(),
        (field) => hidden.has(`instance.general.${field}`),
      );
      const updated = await svc.updateGeneral(req.body);
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      await Promise.all(
        companyIds.map((companyId) =>
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "instance.settings.general_updated",
            entityType: "instance_settings",
            entityId: updated.id,
            details: {
              general: updated.general,
              changedKeys: Object.keys(req.body).sort(),
            },
          }),
        ),
      );
      res.json(updated.general);
    },
  );

  router.get("/instance/settings/experimental", async (req, res) => {
    assertBoardOrgAccess(req);
    res.set("Cache-Control", "private, no-store");
    res.json(experimentalForViewer(req, await svc.getExperimental()));
  });

  router.patch(
    "/instance/settings/experimental",
    validate(patchInstanceExperimentalSettingsSchema),
    async (req, res) => {
      assertCanManageExperimentalSettings(req);
      if ("enableThreeColumnDecisionInbox" in req.body && !hasExperimentalFeatureGrant(req.actor, "enableThreeColumnDecisionInbox")) {
        throw forbidden("This account does not have access to the 3-column decision inbox.");
      }
      // Hiding the whole Experimental page floors every toggle; otherwise
      // only individually hidden keys are floored.
      const hidden = getHiddenSettings();
      await assertNoHiddenSettingChanges(
        req.body,
        () => svc.getExperimental(),
        (field) =>
          field !== "enableEnvironments"
          && field !== "enableNativeRunner"
          && field !== "enableRecords"
          && (hidden.has("instance.experimental") || hidden.has(`instance.experimental.${field}`)),
      );
      const updated = await svc.updateExperimental(req.body);
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      await Promise.all(
        companyIds.map((companyId) =>
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "instance.settings.experimental_updated",
            entityType: "instance_settings",
            entityId: updated.id,
            details: {
              experimental: updated.experimental,
              changedKeys: Object.keys(req.body).sort(),
            },
          }),
        ),
      );
      res.json(experimentalForViewer(req, updated.experimental));
    },
  );

  // The exemption list is instance-wide. A member who is not an instance
  // admin sees only the exempt agents of the companies they belong to.
  const visibleExemptAgentIds = async (req: Request, exemptAgentIds: string[]): Promise<string[]> => {
    if (exemptAgentIds.length === 0 || req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
      return exemptAgentIds;
    }
    const memberCompanyIds = new Set(req.actor.companyIds ?? []);
    const agentCompanies = await listAgentCompanies(db, exemptAgentIds);
    return exemptAgentIds.filter(id => memberCompanyIds.has(agentCompanies.get(id) ?? ""));
  };

  const readTaskDrainStatus: RequestHandler = async (req, res) => {
    assertBoardOrgAccess(req);
    if (req.query.upgradeReadiness === "1") {
      // This covers all companies and must not expose instance-wide work to a member.
      assertCanManageInstanceSettings(req);
      res.json({ ...heartbeat.getTaskDrainStatus(), upgradeReadiness: await heartbeat.readUpgradeReadiness() });
      return;
    }
    if (req.query.idleSleepSafety === "1") {
      // The report covers every company in this process. Ordinary company
      // members may read process counters, but not instance-wide work state.
      assertCanManageInstanceSettings(req);
      const domainDeadlines = req.query.scheduledWake === "domain-deadlines-v1";
      const capabilities = verifiedIdleCapabilities(req);
      if (domainDeadlines && capabilities?.deadlineCatalog !== "domain_deadlines_v1") {
        throw forbidden("Domain deadline reports require the signed Cloud deadline catalog");
      }
      const scheduledIssueMonitors = req.query.scheduledWake === "2" || domainDeadlines;
      const scheduledRoutines = req.query.scheduledWake === "1" || scheduledIssueMonitors;
      if (scheduledRoutines && req.actor.source !== "cloud_control") {
        throw forbidden("Scheduled wake reports require Cloud control authority");
      }
      // A checkpoint performs platform-owned backup work. Tenant owners can
      // have instance-admin elevation, but that must not grant the manual
      // backup authority which managed instances deliberately withhold.
      if (prepareIdleDatabaseBackup && isCloudManagedInstance() && req.actor.source !== "cloud_control") {
        throw forbidden("Backup checkpoints are platform-managed on cloud-managed instances", {
          code: "database_backups_platform_managed",
        });
      }
      const idleSleepSafety = await readIdleSleepSafety(db, () => heartbeat.getTaskDrainStatus(), Date.now,
        typeof req.query.ownerId === "string" ? req.query.ownerId : undefined,
        diagnostic => readIdleLocalWork({ backupCheckpoint: Boolean(prepareIdleDatabaseBackup), diagnostic,
          deadlineCapability: domainDeadlines ? capabilities : undefined }),
        pluginWorkers?.inspectIdleSleep?.bind(pluginWorkers), prepareIdleDatabaseBackup, scheduledRoutines, scheduledIssueMonitors,
        { deadlineOwners, incomingWake: capabilities, deadlineCapability: domainDeadlines ? capabilities : undefined,
          prepareLocalWork: async ({ canPrepare }) => {
            const result = await heartbeat.prepareIdleWarmNativeSessionsForSleep({ canRetire: canPrepare });
            if (result.busy || result.failed) return "present";
            return prepareIdlePluginLifecycle ? prepareIdlePluginLifecycle({ canRetire: canPrepare }) : "none";
          },
          ...(req.query.idleSleepDiagnostics === "1" ? { collectDiagnostics: true } : {}) });
      res.json({ ...heartbeat.getTaskDrainStatus(), idleSleepSafety });
      return;
    }
    const status = heartbeat.getTaskDrainStatus();
    res.json({ ...status, exemptAgentIds: await visibleExemptAgentIds(req, status.exemptAgentIds) });
  };
  router.get("/instance/task-drain", readTaskDrainStatus);
  router.post("/instance/task-drain/status", async (req, res, next) => {
    if (req.actor.source !== "cloud_control" || verifiedCloudControlClaims(req)?.action !== "task-drain:read-body") {
      throw forbidden("Cloud body-bound read authority is required");
    }
    await readTaskDrainStatus(req, res, next);
  });

  router.post(
    "/instance/task-drain",
    validate(startTaskDrainRequestSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      const ttlMs = req.body.ttlMs ?? null;
      // The whole read-audit-apply sequence runs as one queued transition
      // (see withTaskDrainTransition above), so an overlapping start or
      // stop cannot commit its audit row, or apply its live state, out of
      // order against this one. computeTaskDrain runs inside the turn so
      // startedAt reflects the moment this request actually took effect,
      // not the moment it arrived and was queued behind another transition.
      const drain = await withTaskDrainTransition(async () => {
        const prior = heartbeat.getTaskDrainStatus();
        if (prior?.ownerId || (req.body.purpose === "idle" && prior?.draining)) {
          throw conflict("Another task drain is already active");
        }
        const computed = heartbeat.computeTaskDrain({ ttlMs,
          ...(req.body.purpose === "idle" ? { purpose: "idle" as const } : {}),
          ...(req.body.exemptAgentIds?.length ? { exemptAgentIds: req.body.exemptAgentIds } : {}) });
        // One transaction for every company's audit row, so a write that
        // succeeds for one company and fails for another never leaves a
        // partial activity history behind — either every company gets the
        // record, or none does. The drain mutation below runs only after
        // this transaction commits, so a failed write leaves the live
        // drain untouched and there is no partial state to roll back.
        // Each company's audit row names only that company's exempt agents.
        const agentCompanies = await listAgentCompanies(db, computed.exemptAgentIds ?? []);
        const companyExemptAgentIds = (companyId: string) =>
          (computed.exemptAgentIds ?? []).filter(id => agentCompanies.get(id) === companyId);
        const postCommitActivityPublications: ActivityPublication[] = [];
        await db.transaction((tx) =>
          Promise.all(
            companyIds.map((companyId) =>
              logActivity(tx as unknown as Db, {
                companyId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentId: actor.agentId,
                runId: actor.runId,
                agentApiKeyId: actor.agentApiKeyId,
                action: "instance.task_drain.started",
                entityType: "instance_settings",
                entityId: "default",
                details: {
                  startedAt: computed.startedAt,
                  expiresAt: computed.expiresAt,
                  ...(computed.ownerId ? { purpose: "idle", ownerId: computed.ownerId } : {}),
                  ...(companyExemptAgentIds(companyId).length ? { exemptAgentIds: companyExemptAgentIds(companyId) } : {}),
                },
              }, postCommitActivityPublications),
            ),
          ),
        );
        heartbeat.applyTaskDrain(computed);
        // The audit record already committed, so a failure to publish it
        // here is not a reason to undo the drain: reverting the in-memory
        // state at this point would desync it from the committed row.
        // Swallow a publish failure so it cannot turn a committed mutation
        // into a false 500.
        publishActivitiesBestEffort(postCommitActivityPublications, "instance.task_drain.started");
        return computed;
      });
      res.json(drain);
    },
  );

  router.delete("/instance/task-drain", async (req, res) => {
    assertCanManageInstanceSettings(req);
    const actor = getActorInfo(req);
    const companyIds = await svc.listCompanyIds();
    // See the POST handler above for why the whole read-audit-apply
    // sequence runs inside withTaskDrainTransition: it queues this stop
    // behind any transition already in flight, so it cannot read a status
    // an overlapping request is about to make stale, and its audit row and
    // its live-state mutation always land in the same order as every other
    // queued transition.
    const wasActive = await withTaskDrainTransition(async () => {
      const priorStatus = heartbeat.getTaskDrainStatus();
      if ((priorStatus.ownerId || req.query.ownerId !== undefined) &&
          (typeof req.query.ownerId !== "string" || req.query.ownerId !== priorStatus.ownerId)) {
        throw conflict("Task drain ownership changed");
      }
      // Read wasActive once, here, and use this same value for the audit
      // detail and the response body below. A TTL that expires between two
      // separate reads would otherwise make the two values disagree.
      const wasActive = priorStatus.draining;
      // See the POST handler above for why this is one transaction, and why
      // the drain mutation runs only after it commits.
      const postCommitActivityPublications: ActivityPublication[] = [];
      await db.transaction((tx) =>
        Promise.all(
          companyIds.map((companyId) =>
            logActivity(tx as unknown as Db, {
              companyId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              action: "instance.task_drain.stopped",
              entityType: "instance_settings",
              entityId: "default",
              details: {
                wasActive,
              },
            }, postCommitActivityPublications),
          ),
        ),
      );
      heartbeat.stopTaskDrain();
      pluginWorkers?.releaseIdleSleep?.();
      // See the POST handler above for why a publish failure here is
      // swallowed instead of failing the route: the audit record already
      // committed, so a publish failure here must not undo a drain-stop
      // that is already correct in the database, and must not report the
      // stop as failed when it succeeded.
      publishActivitiesBestEffort(postCommitActivityPublications, "instance.task_drain.stopped");
      return wasActive;
    });
    if (wasActive) {
      void heartbeat.resumeQueuedRunsAfterDrain().catch(err => {
        logger.error({ err }, "failed to resume queued work after task drain; durable work remains queued");
      });
    }
    res.json({ wasActive });
  });

  // Cloud lifecycle read-back: the harness answers a tenant's archive
  // doorbell by asking this instance what the Cloud-pinned primary
  // company's status actually is, so the shared-token doorbell can stay a
  // hint (see cloud-lifecycle-sync.ts). Reached by the harness with a
  // `lifecycle:read` Cloud control assertion. Instance-admin only for
  // humans: the response summarizes lifecycle state across EVERY company
  // on the instance, which a board member scoped to one company must not
  // be able to infer.
  router.get("/instance/lifecycle", async (req, res) => {
    assertCanManageInstanceSettings(req);
    const stackId = getCloudStackContext()?.stackId;
    if (!stackId) {
      res.status(404).json({ error: "not_cloud_managed" });
      return;
    }
    const primaryCompanyId = cloudTenantPrimaryCompanyId(stackId);
    const rows = await db
      .select({ id: companies.id, status: companies.status })
      .from(companies);
    const primary = rows.find((row) => row.id === primaryCompanyId);
    res.json({
      primaryCompanyId,
      primaryCompanyStatus: primary?.status ?? "missing",
      otherUnarchivedCompanyCount: rows.filter(
        (row) => row.id !== primaryCompanyId && row.status !== "archived",
      ).length,
    });
  });

  // Cloud restore counterpart: "Resume organization" on a stack that was
  // archived because its primary company was archived must bring the
  // company back too, or the tenant's next doorbell would re-archive the
  // stack the customer just resumed. Idempotent: a primary company that is
  // not archived reports changed:false. Reached by the harness with a
  // `lifecycle:unarchive-primary` control assertion; instance admins hold
  // the same power through PATCH /api/companies/:id already.
  router.post("/instance/lifecycle/unarchive-primary", async (req, res) => {
    assertCanManageInstanceSettings(req);
    const stackId = getCloudStackContext()?.stackId;
    if (!stackId) {
      res.status(404).json({ error: "not_cloud_managed" });
      return;
    }
    const primaryCompanyId = cloudTenantPrimaryCompanyId(stackId);
    const companySvc = companyService(db);
    const existing = await companySvc.getById(primaryCompanyId);
    if (!existing) {
      res.status(404).json({ error: "primary_company_not_found" });
      return;
    }
    if (existing.status !== "archived") {
      res.json({ status: existing.status, changed: false });
      return;
    }
    // Attribution: only the harness's synthetic cloud_control actor logs
    // as the Cloud system identity; a human instance admin calling this
    // endpoint is recorded as themselves, exactly like an in-product
    // unarchive.
    const actor = req.actor.source === "cloud_control"
      ? { actorType: "system" as const, actorId: "paperclip-cloud", agentId: null, runId: null }
      : (() => {
          const info = getActorInfo(req);
          return {
            actorType: info.actorType,
            actorId: info.actorId,
            agentId: info.agentId,
            runId: info.runId,
          };
        })();
    const updated = await companySvc.update(primaryCompanyId, { status: "active" }, actor);
    res.json({ status: updated?.status ?? "active", changed: true });
  });

  // Live-reload Cloud managed-config changes (features and experimental
  // visibility allowlists) in memory without restarting the container or
  // taking a task drain. Boot-time sections (`plugins`, `environments`,
  // `pluginEnvironments`) return 409 so Cloud falls back to a rolling restart.
  // Lives in Core alongside `/instance/task-drain` (rule exception for
  // `prefer-plugins-over-core.mdc`) because `PAPERCLIP_MANAGED_CONFIG` and
  // body-bound `cloud_control` assertions are Core's process-wide security
  // boundary; an external plugin cannot mutate Core's in-process managed
  // overlay without weakening that boundary.
  router.put("/instance/managed-config", async (req, res) => {
    if (
      req.actor.source !== "cloud_control"
      || verifiedCloudControlClaims(req)?.action !== "managed-config:apply"
    ) {
      throw forbidden("Cloud body-bound managed-config authority is required");
    }
    const serialized = (req.body as { serialized?: unknown } | undefined)?.serialized;
    if (typeof serialized !== "string" || serialized.trim().length === 0) {
      res.status(400).json({ error: "serialized managed-config JSON string is required" });
      return;
    }
    const outcome = await withManagedConfigTransition(async () => {
      let prepared: ReturnType<typeof prepareLiveManagedInstanceConfig>;
      try {
        prepared = prepareLiveManagedInstanceConfig(serialized);
      } catch (error) {
        return {
          status: 400 as const,
          body: { error: error instanceof Error ? error.message : String(error) },
        };
      }
      if (!prepared.ok) {
        return {
          status: 409 as const,
          body: {
            applied: false,
            liveReloaded: false,
            restartRequired: true,
            reason: prepared.reason,
            ...(prepared.reason === "boot_sections_changed"
              ? { changedSections: prepared.changedSections }
              : {}),
          },
        };
      }
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      const postCommitActivityPublications: ActivityPublication[] = [];
      const committed = await svc.applyLiveManagedConfig(prepared, {
        beforeCommit: async (tx) => {
          await Promise.all(
            companyIds.map((companyId) =>
              logActivity(
                tx as unknown as Db,
                {
                  companyId,
                  actorType: actor.actorType,
                  actorId: actor.actorId,
                  agentId: actor.agentId,
                  runId: actor.runId,
                  agentApiKeyId: actor.agentApiKeyId,
                  action: "instance.managed_config.live_reloaded",
                  entityType: "instance_settings",
                  entityId: "default",
                  details: {
                    contentHash: prepared.contentHash,
                  },
                },
                postCommitActivityPublications,
              ),
            ),
          );
        },
        afterCommit: () => {
          publishActivitiesBestEffort(postCommitActivityPublications, "instance.managed_config.live_reloaded");
        },
      });
      return {
        status: 200 as const,
        body: {
          applied: true,
          liveReloaded: true,
          contentHash: committed.contentHash,
        },
      };
    });
    res.status(outcome.status).json(outcome.body);
  });

  return router;
}
