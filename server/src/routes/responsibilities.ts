import { agentMayReportFor, dashboardOwner } from "./responsibility-owner.js";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  createResponsibilitySchema,
  delegateResponsibilitySchema,
  deleteResponsibilityQuerySchema,
  fileResponsibilityItemsSchema,
  linkResponsibilitySchema,
  listResponsibilitiesQuerySchema,
  proposeResponsibilitySchema,
  responsibilityLinkLookupQuerySchema,
  unfileResponsibilityItemsSchema,
  updateResponsibilitySchema,
  type LinkResponsibility,
  type ResponsibilityFileItemKind,
  type ResponsibilityArea,
  type ResponsibilityLinkLookupQuery,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { responsibilitiesDisabledError } from "../services/responsibilities-disabled.js";
import { responsibilityAreaService, type ResponsibilityAreaCreateActor } from "../services/responsibility-areas.js";
import { validate } from "../middleware/validate.js";
import {
  authorizationDeniedDetails,
  issueReadSqlCondition,
  projectReadSqlCondition,
} from "../services/authorization.js";
import {
  accessService,
  heartbeatService,
  instanceSettingsService,
  issueReferenceService,
  logActivity,
} from "../services/index.js";
import {
  assertResponsibilityCoordinationAccessInTx,
  attachDatabaseToResponsibility,
  detachDatabaseFromResponsibility,
} from "../services/coordination/responsibility-access.js";
import { authorizeAndAuditTeamBreakGlass, isBreakGlassRequested } from "../services/team-break-glass.js";
import { resolveRecordServiceActor } from "../services/index.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import { skillAccessService } from "../services/skill-access.js";
import {
  reportVersionOf,
  responsibilityAgentChangeService,
  responsibilityDeletionKey,
} from "../services/responsibility-agent-changes.js";
import {
  responsibilityService,
  type ResponsibilityLinkTarget,
  type ResponsibilityLookupTarget,
  type ResponsibilityReadScope,
} from "../services/responsibilities.js";
import { AGENT_PERSON_RULE, agentActsForResponsibilityOwner, agentPersonInCompany } from "./agent-person-authz.js";
import {
  assertBoard,
  assertBoardOrAgent,
  assertCompanyAccess,
  getAccessibleResource,
  getActorInfo,
} from "./authz.js";

const NOT_FOUND = "Responsibility not found";

const AGENT_LINKABLE_STATUSES = new Set(["proposed", "active"]);

function fileTarget(
  item: { kind: Exclude<ResponsibilityFileItemKind, "record_database">; id: string },
): ResponsibilityLinkTarget {
  return { kind: item.kind === "task" ? "issue" : item.kind, id: item.id };
}

function linkTargetType(link: { projectId: string | null; issueId: string | null; routineId: string | null }) {
  return link.projectId ? "project" : link.issueId ? "issue" : link.routineId ? "routine" : "skill";
}

function linkTarget(body: LinkResponsibility): ResponsibilityLinkTarget {
  if (body.projectId) return { kind: "project", id: body.projectId };
  if (body.issueId) return { kind: "issue", id: body.issueId };
  if (body.skillId) return { kind: "skill", id: body.skillId };
  return { kind: "routine", id: body.routineId! };
}

function lookupTarget(query: ResponsibilityLinkLookupQuery): ResponsibilityLookupTarget {
  if (query.recordDatabaseId) return { kind: "record_database", id: query.recordDatabaseId };
  if (query.projectId) return { kind: "project", id: query.projectId };
  if (query.issueId) return { kind: "issue", id: query.issueId };
  if (query.skillId) return { kind: "skill", id: query.skillId };
  return { kind: "routine", id: query.routineId! };
}

export function boardCanManageResponsibilityOwner(req: Request, _companyId: string, ownerUserId: string) {
  return req.actor.type === "board" && req.actor.userId === ownerUserId;
}

export function responsibilityRoutes(db: Db, opts: { heartbeat?: IssueAssignmentWakeupDeps } = {}) {
  const router = Router();
  const access = accessService(db);
  const agentChanges = responsibilityAgentChangeService(db);
  const settings = instanceSettingsService(db);
  const svc = responsibilityService(db);
  const references = issueReferenceService(db);
  const heartbeat = opts.heartbeat ?? heartbeatService(db);

  /**
   * The create body for this actor: a person, or an agent acting for a person
   * in the company, may send only a title (the bar is set later); any other
   * agent proposing one must always send the whole bar.
   */
  async function validateCreateResponsibility(req: Request, _res: Response, next: NextFunction) {
    const recordsEnabled = (await settings.getExperimental()).enableRecords === true;
    const fullCreate =
      recordsEnabled ||
      req.actor.type !== "agent" ||
      (await agentPersonInCompany(db, req, req.params.companyId as string)) !== null;
    req.body = (fullCreate ? createResponsibilitySchema : proposeResponsibilitySchema).parse(req.body);
    next();
  }

  // Same gate and message shape the status-card routes use when their flag is off.
  async function assertResponsibilitiesEnabled() {
    const experimental = await settings.getExperimental();
    if (experimental.enableResponsibilities !== true) throw responsibilitiesDisabledError();
  }

  /** Agents also pass the company-scope read boundary (low-trust agents do not). */
  async function assertAgentCompanyScope(req: Request, companyId: string) {
    if (req.actor.type !== "agent") return;
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) {
      throw forbidden(
        "Responsibilities are outside this agent's authorization boundary",
        authorizationDeniedDetails(decision),
      );
    }
  }

  async function assertCompanyRead(req: Request, companyId: string) {
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" && req.actor.type !== "agent") throw forbidden("User or agent access required");
    await assertAgentCompanyScope(req, companyId);
  }

  /** The reader's visibility in `companyId`, including which of its skills they may see. */
  async function readScope(
    req: Request,
    companyId: string,
    opts: { includeSkills?: boolean } = {},
  ): Promise<ResponsibilityReadScope> {
    const [issueReadCondition, projectReadCondition, skillReadCondition] = await Promise.all([
      issueReadSqlCondition(db, req.actor),
      projectReadSqlCondition(db, req.actor),
      opts.includeSkills === false ? Promise.resolve(undefined) : skillAccessService(db, req.actor).condition(companyId),
    ]);
    return { issueReadCondition, projectReadCondition, skillReadCondition };
  }

  const boardCanManageOwner = boardCanManageResponsibilityOwner;

  function assertBoardCanManage(req: Request, row: { companyId: string; ownerUserId: string }) {
    if (!boardCanManageOwner(req, row.companyId, row.ownerUserId)) {
      throw forbidden("Only the person who owns this responsibility can change it");
    }
  }

  async function loadForRead(req: Request, res: Response, reporting = false) {
    const row = await getAccessibleResource(req, res, svc.getById(req.params.id as string), NOT_FOUND);
    if (!row) return null;
    await assertCompanyRead(req, row.companyId);
    if (!(reporting && agentMayReportFor(req, row.ownerUserId) && row.status === "active")) {
      const recordsEnabled = (await settings.getExperimental()).enableRecords === true;
      const isTeamOrRestricted = Boolean(row.ownerTeamId) || row.accessMode === "restricted";
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        isBreakGlassRequested(req.query as Record<string, unknown>)
      ) {
        await authorizeAndAuditTeamBreakGlass(db, {
          companyId: row.companyId,
          teamId: row.ownerTeamId ?? null,
          actor: req.actor,
          resourceType: "responsibility",
          resourceId: row.id,
        });
      } else if (recordsEnabled || isTeamOrRestricted) {
        const coordActor = await resolveRecordServiceActor(db, req, row.companyId);
        await assertResponsibilityCoordinationAccessInTx({
          tx: db,
          responsibilityId: row.id,
          companyId: row.companyId,
          actor: coordActor,
          action: "read",
        });
      } else {
        await dashboardOwner(db, req, row.companyId, row.ownerUserId);
      }
    }
    return row;
  }

  /** Load for a mutation: board users must manage the owner (or hold edit/manage coordination access when Records are enabled or team-scoped); agents pass the company-scope boundary. */
  async function loadForWrite(
    req: Request,
    res: Response,
    requiredBoardAction: "edit" | "manage" = "edit",
  ) {
    const row = await loadForRead(req, res);
    if (!row) return null;
    if (req.actor.type === "board") {
      const recordsEnabled = (await settings.getExperimental()).enableRecords === true;
      const isTeamOrRestricted = Boolean(row.ownerTeamId) || row.accessMode === "restricted";
      if (recordsEnabled || isTeamOrRestricted) {
        const coordActor = await resolveRecordServiceActor(db, req, row.companyId);
        await assertResponsibilityCoordinationAccessInTx({
          tx: db,
          responsibilityId: row.id,
          companyId: row.companyId,
          actor: coordActor,
          action: requiredBoardAction,
        });
      } else {
        assertBoardCanManage(req, row);
      }
    }
    return row;
  }

  async function assertAgentMayFileUnder(req: Request, row: { companyId: string; ownerUserId: string; status: string }) {
    if (req.actor.type === "agent" && !AGENT_LINKABLE_STATUSES.has(row.status)
      && !(await agentActsForResponsibilityOwner(db, req, row.companyId, row.ownerUserId))) {
      throw unprocessable("Agents can only file work under a proposed or active responsibility");
    }
  }

  /** A board user who manages the owner (or holds coordination access when Records are enabled or team-scoped), or an agent acting for someone who does (versioned as the agent's change). */
  async function assertWriter(
    req: Request,
    row: { id: string; companyId: string; ownerUserId: string; ownerTeamId?: string | null; accessMode?: string | null },
    requiredBoardAction: "edit" | "manage" = "edit",
  ) {
    if (req.actor.type === "board") {
      const recordsEnabled = (await settings.getExperimental()).enableRecords === true;
      const isTeamOrRestricted = Boolean(row.ownerTeamId) || row.accessMode === "restricted";
      if (recordsEnabled || isTeamOrRestricted) {
        const coordActor = await resolveRecordServiceActor(db, req, row.companyId);
        await assertResponsibilityCoordinationAccessInTx({
          tx: db,
          responsibilityId: row.id,
          companyId: row.companyId,
          actor: coordActor,
          action: requiredBoardAction,
        });
      } else {
        assertBoardCanManage(req, row);
      }
      return null;
    }
    const personUserId = await agentActsForResponsibilityOwner(db, req, row.companyId, row.ownerUserId);
    if (!personUserId) {
      throw forbidden(`Only the person who owns this responsibility can change it, and this agent's run does not act for such a person. ${AGENT_PERSON_RULE}.`);
    }
    return { personUserId, agentId: getActorInfo(req).actorId };
  }

  type ScopedServices = { svc: ReturnType<typeof responsibilityService>; areas: ReturnType<typeof responsibilityAreaService> };

  /**
   * Run a change in one transaction, on services bound to it. An agent's
   * change for a person (`ownerUserIds`) is also saved as a version of those
   * Dashboards they can undo, in the same transaction; the response names it
   * in `X-Paperclip-Dashboard-Version` (only active responsibilities and their
   * areas are on a Dashboard).
   */
  async function inChange<T>(
    req: Request,
    res: Response,
    input: { companyId: string; ownerUserIds: readonly string[]; createdAreaIds?: (result: NoInfer<T>) => readonly string[] },
    mutate: (scoped: ScopedServices) => Promise<T>,
  ): Promise<T> {
    const run = (tx: Db) => mutate({ svc: responsibilityService(tx), areas: responsibilityAreaService(tx) });
    const actor = getActorInfo(req);
    if (req.actor.type !== "agent" || !actor.agentId || input.ownerUserIds.length === 0) {
      return db.transaction((tx) => run(tx as unknown as Db));
    }
    return agentChanges.record({
      companyId: input.companyId, ownerUserIds: input.ownerUserIds, agentId: actor.agentId,
      createdAreaIds: input.createdAreaIds,
      // The response names the version of the first owner: the one whose responsibility this is.
      onVersion: reportVersionOf(res, input.ownerUserIds[0]!),
    }, run);
  }

  /** Who an area made from `areaTitle` is by: a person, an agent acting for one, or a proposing agent. */
  function areaActorFor(req: Request, actsFor: string | null): ResponsibilityAreaCreateActor {
    const agentId = getActorInfo(req).actorId;
    if (req.actor.type !== "agent") return { type: "board" };
    return actsFor ? { type: "board", viaAgentId: agentId } : { type: "agent", agentId };
  }

  async function logAreaCreated(req: Request, area: ResponsibilityArea) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: area.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "responsibility_area.created",
      entityType: "responsibility_area",
      entityId: area.id,
      details: { title: area.title, status: area.status, source: area.source },
    });
  }

  async function logMutation(
    req: Request,
    companyId: string,
    action: string,
    entityId: string,
    details?: Record<string, unknown>,
  ) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "responsibility",
      entityId,
      // An agent's change records the person it acted for: "agent X, for person Y".
      details: req.actor.type === "agent" && req.actor.onBehalfOfUserId
        ? { ...details, onBehalfOfUserId: req.actor.onBehalfOfUserId }
        : details,
    });
  }

  async function logAreaActivated(req: Request, area: ResponsibilityArea | null, responsibilityId: string) {
    if (!area) return;
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: area.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "responsibility_area.activated",
      entityType: "responsibility_area",
      entityId: area.id,
      details: { title: area.title, responsibilityId },
    });
  }

  router.get("/companies/:companyId/responsibilities", async (req, res) => {
    await assertResponsibilitiesEnabled();
    const companyId = req.params.companyId as string;
    await assertCompanyRead(req, companyId);
    const query = listResponsibilitiesQuerySchema.parse(req.query);
    const [ownerUserId, scope] = await Promise.all([
      dashboardOwner(db, req, companyId, query.ownerUserId),
      readScope(req, companyId, { includeSkills: false }),
    ]);
    res.json(await svc.overview(companyId, ownerUserId, {
      includeLetGo: query.includeLetGo,
      scope,
    }));
  });

  router.post("/companies/:companyId/responsibilities", validateCreateResponsibility, async (req, res) => {
    await assertResponsibilitiesEnabled();
    const companyId = req.params.companyId as string;
    await assertCompanyRead(req, companyId);
    const actor = getActorInfo(req);
    const ownerUserId = await dashboardOwner(db, req, companyId, req.body.ownerUserId);
    const actsFor = req.actor.type === "agent" ? ownerUserId : null;
    const { areaTitle, ...body } = req.body as typeof req.body & { areaTitle?: string };
    if (areaTitle && body.areaId) throw unprocessable("Send areaId or areaTitle, not both");
    const { responsibility: created, activatedArea, created: isNew, newArea } = await inChange(req, res, {
      companyId,
      ownerUserIds: actsFor ? [ownerUserId] : [],
      createdAreaIds: (result) => (result.newArea ? [result.newArea.id] : []),
    }, async ({ svc: scoped, areas }: ScopedServices) => {
      // The area by title is made in the same transaction, so a refused create leaves no area behind.
      const area = areaTitle ? await areas.create(companyId, ownerUserId, { title: areaTitle }, areaActorFor(req, actsFor)) : null;
      const recordsEnabled = (await settings.getExperimental()).enableRecords === true;
      const result = await scoped.create(
        companyId,
        { ...body, ...(area ? { areaId: area.area.id } : {}) },
        req.actor.type !== "agent" ? { type: "board", userId: actor.actorId }
          : actsFor ? { type: "board", userId: actsFor, viaAgentId: actor.actorId }
            : { type: "agent", agentId: actor.actorId },
        ownerUserId,
        // An agent's retry, or two of its calls at once, reuse the live one with that title.
        { reuseLiveTitle: req.actor.type === "agent", barOptional: recordsEnabled },
      );
      return { ...result, newArea: area?.created ? area.area : null };
    });
    if (newArea) await logAreaCreated(req, newArea);
    if (!isNew) {
      res.json(await svc.withRollup(created, await readScope(req, companyId)));
      return;
    }
    await logMutation(req, companyId, "responsibility.created", created.id, {
      title: created.title,
      ownerUserId: created.ownerUserId,
      status: created.status,
      source: created.source,
      areaId: created.areaId,
    });
    await logAreaActivated(req, activatedArea, created.id);
    res.status(201).json(await svc.withRollup(created, await readScope(req, companyId)));
  });

  router.get("/responsibilities/:id", async (req, res) => {
    await assertResponsibilitiesEnabled();
    const row = await loadForRead(req, res);
    if (!row) return;
    res.json(await svc.detail(row, await readScope(req, row.companyId), { actor: req.actor }));
  });

  router.patch("/responsibilities/:id", validate(updateResponsibilitySchema), async (req, res) => {
    await assertResponsibilitiesEnabled();
    const reporting = req.body.metricCurrent !== undefined && Object.keys(req.body).length === 1;
    const row = await loadForRead(req, res, reporting);
    if (!row) return;
    if (req.actor.type === "board" && ((await settings.getExperimental()).enableRecords === true || Boolean(row.ownerTeamId) || row.accessMode === "restricted")) {
      const coordActor = await resolveRecordServiceActor(db, req, row.companyId);
      await assertResponsibilityCoordinationAccessInTx({
        tx: db,
        responsibilityId: row.id,
        companyId: row.companyId,
        actor: coordActor,
        action: "edit",
      });
    }
    const scope = await readScope(req, row.companyId);
    const actsFor = req.actor.type === "agent" ? await agentActsForResponsibilityOwner(db, req, row.companyId, row.ownerUserId) : null;
    if (
      req.actor.type === "agent" &&
      !actsFor &&
      !(reporting && agentMayReportFor(req, row.ownerUserId) && row.status === "active")
    ) {
      const ownsProposal =
        row.status === "proposed" &&
        Boolean(
          req.actor.agentId &&
            (row.proposedByAgentId === req.actor.agentId || row.runByAgentId === req.actor.agentId),
        ) &&
        agentMayReportFor(req, row.ownerUserId);
      if (!ownsProposal) {
        throw forbidden(
          `Only the person who owns this responsibility can change it, and this agent's run does not act for such a person. ${AGENT_PERSON_RULE}.`,
        );
      }
      if ((await settings.getExperimental()).enableRecords === true) {
        const coordActor = await resolveRecordServiceActor(db, req, row.companyId);
        await assertResponsibilityCoordinationAccessInTx({
          tx: db,
          responsibilityId: row.id,
          companyId: row.companyId,
          actor: coordActor,
          action: "edit",
        });
      }
    }
    const { areaTitle, ...patch } = req.body as typeof req.body & { areaTitle?: string };
    if (areaTitle && patch.areaId !== undefined) throw unprocessable("Send areaId or areaTitle, not both");
    const { responsibility: updated, activatedArea, newArea } = await inChange(req, res, {
      companyId: row.companyId,
      ownerUserIds: actsFor ? [row.ownerUserId] : [],
      createdAreaIds: (result) => (result.newArea ? [result.newArea.id] : []),
    }, async ({ svc: scoped, areas }: ScopedServices) => {
      // The area by title is made in the same transaction, so a refused change leaves no area behind.
      const area = areaTitle ? await areas.create(row.companyId, row.ownerUserId, { title: areaTitle }, areaActorFor(req, actsFor)) : null;
      if (area) patch.areaId = area.area.id;
      const result = await scoped.update(
        row,
        patch,
        req.actor.type !== "agent" ? { type: "board", userId: getActorInfo(req).actorId }
          : actsFor ? { type: "board", userId: actsFor, viaAgentId: getActorInfo(req).actorId }
            : { type: "agent", agentId: getActorInfo(req).actorId, scope },
      );
      return { ...result, newArea: area?.created ? area.area : null };
    });
    if (newArea) await logAreaCreated(req, newArea);
    const otherFields = Object.keys(patch).filter((key) => key !== "metricCurrent");
    if (otherFields.length > 0) {
      await logMutation(req, row.companyId, "responsibility.updated", row.id, {
        fields: otherFields,
        ...(patch.status !== undefined ? { fromStatus: row.status, toStatus: updated.status } : {}),
        ...(patch.healthOverride !== undefined ? { healthOverride: updated.healthOverride } : {}),
        ...(patch.areaId !== undefined ? { fromAreaId: row.areaId, toAreaId: updated.areaId } : {}),
        ...(patch.runByAgentId !== undefined ? { fromRunByAgentId: row.runByAgentId, toRunByAgentId: updated.runByAgentId } : {}),
      });
    }
    if (patch.metricCurrent !== undefined) {
      await logMutation(req, row.companyId, "responsibility.metric_updated", row.id, {
        metricName: updated.metricName,
        from: row.metricCurrent === null ? null : Number(row.metricCurrent),
        to: updated.metricCurrent === null ? null : Number(updated.metricCurrent),
      });
    }
    await logAreaActivated(req, activatedArea, row.id);
    res.json(await svc.withRollup(updated, scope));
  });

  router.delete("/responsibilities/:id", async (req, res) => {
    await assertResponsibilitiesEnabled();
    assertBoardOrAgent(req);
    const row = await loadForWrite(req, res, "manage");
    if (!row) return;
    let confirmationId: string | null = null;
    if (req.actor.type === "agent") {
      // Permanent and not undoable: an agent deletes only after the person accepts its confirmation card.
      const writer = (await assertWriter(req, row))!;
      const card = await agentChanges.assertConfirmedDeletion({
        companyId: row.companyId,
        agentId: writer.agentId,
        interactionId: deleteResponsibilityQuerySchema.parse(req.query).confirmationId,
        key: responsibilityDeletionKey("responsibility", row.id),
        ownerUserId: row.ownerUserId,
      });
      confirmationId = card.id;
    }
    const removed = await svc.remove(row);
    if (!removed) {
      res.status(404).json({ error: NOT_FOUND });
      return;
    }
    await logMutation(req, row.companyId, "responsibility.deleted", row.id, {
      title: row.title,
      ownerUserId: row.ownerUserId,
      ...(confirmationId ? { confirmationInteractionId: confirmationId } : {}),
    });
    res.json(removed);
  });

  router.post("/responsibilities/:id/links", validate(linkResponsibilitySchema), async (req, res) => {
    await assertResponsibilitiesEnabled();
    const row = await loadForWrite(req, res);
    if (!row) return;
    await assertAgentMayFileUnder(req, row);
    const target = linkTarget(req.body);
    const actsFor = req.actor.type === "agent" ? await agentActsForResponsibilityOwner(db, req, row.companyId, row.ownerUserId) : null;
    const scope = await readScope(req, row.companyId);
    const result = await inChange(req, res, { companyId: row.companyId, ownerUserIds: actsFor ? [row.ownerUserId] : [] },
      ({ svc: scoped }) => scoped.link(row, target, scope));
    if (result.created) {
      await logMutation(req, row.companyId, "responsibility.linked", row.id, {
        linkId: result.link.id,
        targetType: target.kind,
        targetId: target.id,
      });
    }
    const body = { link: result.link };
    if (result.created) {
      res.status(201).json(body);
      return;
    }
    res.json(body);
  });

  router.delete("/responsibilities/:id/links/:linkId", async (req, res) => {
    await assertResponsibilitiesEnabled();
    const row = await loadForWrite(req, res);
    if (!row) return;
    await assertWriter(req, row);
    const actsFor = req.actor.type === "agent" ? row.ownerUserId : null;
    const removed = await inChange(req, res, { companyId: row.companyId, ownerUserIds: actsFor ? [row.ownerUserId] : [] },
      ({ svc: scoped }) => scoped.unlink(row, req.params.linkId as string));
    if (!removed) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    const targetType = linkTargetType(removed);
    await logMutation(req, row.companyId, "responsibility.unlinked", row.id, {
      linkId: removed.id,
      targetType,
      targetId: removed.projectId ?? removed.issueId ?? removed.routineId ?? removed.skillId,
    });
    res.json(removed);
  });

  /**
   * File projects, tasks and routines under a responsibility in one step;
   * with `moveFrom` they also leave that responsibility (or, with `all`, every
   * other proposed or active one of the same owner). A board user who manages
   * the owner, or an agent acting for such a person; an agent's change is
   * saved as a Dashboard version the person can undo. Without `moveFrom`, any
   * agent may also file under a proposed or active one, as with `/links`.
   */
  router.post("/responsibilities/:id/file", validate(fileResponsibilityItemsSchema), async (req, res) => {
    await assertResponsibilitiesEnabled();
    const row = await loadForWrite(req, res);
    if (!row) return;
    if (req.body.moveFrom) await assertWriter(req, row);
    else await assertAgentMayFileUnder(req, row);
    const actsFor = req.actor.type === "agent" ? await agentActsForResponsibilityOwner(db, req, row.companyId, row.ownerUserId) : null;
    const rawItems = req.body.items as Array<{ kind: ResponsibilityFileItemKind; id: string }>;
    const dbItems = rawItems.filter((item) => item.kind === "record_database");
    const stdItems = rawItems.filter(
      (item): item is { kind: Exclude<ResponsibilityFileItemKind, "record_database">; id: string } =>
        item.kind !== "record_database",
    );
    const targets = stdItems.map(fileTarget);
    let moveFromIds: string[] = [];
    const owners = new Set([row.ownerUserId]);
    if (req.body.moveFrom === "all") {
      const candidateIds = await svc.liveIdsOfOwner(row.companyId, row.ownerUserId, row.id);
      for (const sourceId of candidateIds) {
        await assertWriter(req, {
          id: sourceId,
          companyId: row.companyId,
          ownerUserId: row.ownerUserId,
        });
      }
      moveFromIds = candidateIds;
    } else if (req.body.moveFrom && req.body.moveFrom !== row.id) {
      const source = await svc.getById(req.body.moveFrom);
      if (!source || source.companyId !== row.companyId || source.ownerUserId !== row.ownerUserId) throw notFound("Responsibility to move from not found");
      await assertWriter(req, source);
      moveFromIds = [source.id];
      owners.add(source.ownerUserId);
    }
    const scope = await readScope(req, row.companyId);
    const result = targets.length > 0
      ? await inChange(req, res, { companyId: row.companyId, ownerUserIds: req.actor.type === "agent" && !actsFor ? [] : [...owners] },
          ({ svc: scoped }) => scoped.fileItems(row, targets, scope, { moveFromIds }))
      : { filed: [], unfiled: [] };
    const dbFiled: Array<{ link: unknown; created: boolean }> = [];
    if (dbItems.length > 0) {
      const coordActor = await resolveRecordServiceActor(db, req, row.companyId);
      for (const dbItem of dbItems) {
        const attached = await attachDatabaseToResponsibility(db, row.id, dbItem.id, coordActor);
        if (attached.created) {
          await logMutation(req, row.companyId, "responsibility.database_linked", row.id, {
            databaseId: attached.databaseId,
          });
        }
        dbFiled.push({
          link: {
            id: `${row.id}:${attached.databaseId}`,
            companyId: row.companyId,
            responsibilityId: row.id,
            databaseId: attached.databaseId,
          },
          created: attached.created,
        });
      }
    }
    for (const entry of result.filed.filter((item) => item.created)) {
      await logMutation(req, row.companyId, "responsibility.linked", row.id, {
        linkId: entry.link.id,
        targetType: entry.target.kind,
        targetId: entry.target.id,
      });
    }
    for (const link of result.unfiled) {
      await logMutation(req, row.companyId, "responsibility.unlinked", link.responsibilityId, {
        linkId: link.id,
        targetType: linkTargetType(link),
        targetId: link.projectId ?? link.issueId ?? link.routineId ?? link.skillId,
        movedToResponsibilityId: row.id,
      });
    }
    res.json({
      filed: [...result.filed.map((entry) => ({ link: entry.link, created: entry.created })), ...dbFiled],
      unfiled: result.unfiled,
    });
  });

  /** Unfile items from a responsibility by kind and id; items not filed there are skipped. */
  router.post("/responsibilities/:id/unfile", validate(unfileResponsibilityItemsSchema), async (req, res) => {
    await assertResponsibilitiesEnabled();
    const row = await loadForWrite(req, res);
    if (!row) return;
    await assertWriter(req, row);
    const rawItems = req.body.items as Array<{ kind: ResponsibilityFileItemKind; id: string }>;
    const dbItems = rawItems.filter((item) => item.kind === "record_database");
    const stdItems = rawItems.filter(
      (item): item is { kind: Exclude<ResponsibilityFileItemKind, "record_database">; id: string } =>
        item.kind !== "record_database",
    );
    const targets = stdItems.map(fileTarget);
    const removed = targets.length > 0
      ? await inChange(req, res, { companyId: row.companyId, ownerUserIds: [row.ownerUserId] },
          ({ svc: scoped }) => scoped.unfileItems(row, targets))
      : [];
    if (dbItems.length > 0) {
      const coordActor = await resolveRecordServiceActor(db, req, row.companyId);
      for (const dbItem of dbItems) {
        const detached = await detachDatabaseFromResponsibility(db, row.id, dbItem.id, coordActor, {
          directedByUserId: row.ownerUserId,
        });
        if (detached) {
          await logMutation(req, row.companyId, "responsibility.database_unlinked", row.id, {
            databaseId: dbItem.id,
          });
        }
      }
    }
    for (const link of removed) {
      await logMutation(req, row.companyId, "responsibility.unlinked", row.id, {
        linkId: link.id,
        targetType: linkTargetType(link),
        targetId: link.projectId ?? link.issueId ?? link.routineId ?? link.skillId,
      });
    }
    res.json({ unfiled: removed });
  });

  router.post("/responsibilities/:id/delegate", validate(delegateResponsibilitySchema), async (req, res) => {
    await assertResponsibilitiesEnabled();
    assertBoard(req);
    const row = await loadForWrite(req, res);
    if (!row) return;
    if (row.status !== "active") {
      throw unprocessable("Confirm this responsibility before handing work to an agent under it");
    }
    // The same assignment permission the task-create route checks for a board assignee.
    const decision = await access.decide({
      actor: req.actor,
      action: "tasks:assign",
      resource: {
        type: "issue",
        companyId: row.companyId,
        issueId: null,
        projectId: req.body.projectId ?? null,
        parentIssueId: null,
        assigneeAgentId: req.body.assigneeAgentId,
        assigneeUserId: null,
      },
    });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const actor = getActorInfo(req);
    const { issue, link, runByAgentId, runByAgentChanged } = await svc.delegate(row, req.body, {
      userId: actor.actorId,
      runId: actor.runId,
      identityContextId: req.actor.identityContextId ?? null,
      authorizationActor: req.actor,
    }, await readScope(req, row.companyId));
    await references.syncIssue(issue.id);
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.created",
      entityType: "issue",
      entityId: issue.id,
      details: { title: issue.title, identifier: issue.identifier },
    });
    await logMutation(req, row.companyId, "responsibility.delegated", row.id, {
      issueId: issue.id,
      identifier: issue.identifier,
      linkId: link.id,
      assigneeAgentId: issue.assigneeAgentId,
      mode: req.body.mode,
      ...(runByAgentChanged ? { fromRunByAgentId: row.runByAgentId, toRunByAgentId: runByAgentId } : {}),
    });
    void queueIssueAssignmentWakeup({
      heartbeat,
      issue,
      reason: "issue_assigned",
      mutation: "create",
      contextSource: "responsibility.delegate",
      requestedByActorType: "user",
      requestedByActorId: actor.actorId,
    });
    res.status(201).json({ issue, link });
  });

  router.get("/companies/:companyId/responsibility-links/lookup", async (req, res) => {
    await assertResponsibilitiesEnabled();
    const companyId = req.params.companyId as string;
    await assertCompanyRead(req, companyId);
    const query = responsibilityLinkLookupQuerySchema.parse(req.query);
    const recordActor = query.recordDatabaseId
      ? await resolveRecordServiceActor(db, req, companyId)
      : undefined;
    const responsibilities = await svc.lookup(
      companyId,
      await dashboardOwner(db, req, companyId),
      lookupTarget(query),
      await readScope(req, companyId),
      { recordActor },
    );
    res.json({ responsibilities });
  });

  return router;
}
