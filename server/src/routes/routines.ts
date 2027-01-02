import { Router, type Request, type Response } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import { inTextArray, inUuidArray } from "../database-id-filter.js";
import { z } from "zod";
import { triggerUpdateActivityAction } from "../services/routine-trigger-update-plan.js";
import { listProtectedEnvironmentKeyHolders, protectedEnvironmentKeyWarnings } from "../services/protected-environment-keys.js";
import {
  agents,
  authUsers,
  companyMemberships,
  instanceUserRoles,
  routineAccessMembers,
  teamMembers,
  teams,
  type Db,
} from "@paperclipai/db";
import { logRoutineRevisionCreated, resolveRoutineSourceIssueId } from "./routine-revision-activity.js";
import {
  addRoutineAccessMemberSchema,
  createRoutineSchema,
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
  createRoutineTriggerSchema,
  documentAnnotationCommentReactionSchema,
  ROUTINE_STATUSES,
  rotateRoutineTriggerPublicIdSchema,
  rotateRoutineTriggerSecretSchema,
  runRoutineSchema,
  updateDocumentAnnotationThreadSchema,
  updateRoutineSchema,
  updateRoutineTriggerSchema,
  type RoutineAccessMember,
  type RoutineAccessMemberSubjectType,
  type RoutineRevisionDiffResponse,
  type RoutineStatus,
} from "@paperclipai/shared";
import { trackRoutineCreated } from "@paperclipai/shared/telemetry";
import { validate, validateIssueMutationBody } from "../middleware/validate.js";
import { accessService, documentAnnotationService, instanceSettingsService, logActivity, routineService, teamService } from "../services/index.js";
import {
  canRequestAccessRoutine,
  isRequestRoutineOwnerTeamMember,
  resolveRoutineVisibilityActor,
} from "./routine-team-access.js";
import { instanceSettingsService as experimentSettings } from "../services/instance-settings.js";
import { dashboardOwner } from "./responsibility-owner.js";
import { responsibilitiesDisabledError } from "../services/responsibilities-disabled.js";
import {
  agentPersonInCompany,
  assertAgentCanMutateRoutines,
  isRoutineReadableByRequest,
  resolveAgentRequestTrust,
} from "./agent-person-authz.js";
import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo, hasCompanyAccess } from "./authz.js";
import { isDirectSubordinateAgent } from "../services/agent-privacy.js";
import {
  assertNoAgentHostWorkspaceCommandMutation,
  collectIssueWorkspaceCommandPaths,
} from "./workspace-command-authz.js";
import { badRequest, forbidden, unauthorized, unprocessable, unsupportedMediaType } from "../errors.js";
import { getTelemetryClient } from "../telemetry.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

/** Filters for the routine list; all are applied in the query, before any limit. */
const listRoutinesQuerySchema = z.object({
  projectId: z.string().optional(),
  ownerTeamId: z.string().guid().optional(),
  q: z.string().trim().min(1).max(200).optional(),
  status: z.enum(ROUTINE_STATUSES).optional(),
  assigneeAgentId: z.string().guid().optional(),
  responsibleUserId: z.string().trim().min(1).max(200).optional(),
  responsibilityId: z.string().guid().optional(),
  unfiled: z.enum(["true", "false"]).optional(),
  view: z.enum(["autocomplete", "list"]).optional(),
});

export function routineRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router();
  const svc = routineService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const documentAnnotationsSvc = documentAnnotationService(db);
  const access = accessService(db);
  const routineDocumentKey = "description";

  function parseBooleanQuery(value: unknown) {
    return value === true || value === "true" || value === "1";
  }

  function annotationActorInput(req: Request) {
    const actor = getActorInfo(req);
    return {
      actor,
      annotationActor: {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
    };
  }

  function annotationReactionViewer(req: Request) {
    const actor = getActorInfo(req);
    return { actorType: actor.actorType, actorId: actor.actorId };
  }

  async function remapRoutineDescriptionAnnotations(req: Request, routineId: string) {
    const doc = await svc.getDescriptionDocument(routineId);
    if (!doc) return;
    const remapped = await documentAnnotationsSvc.remapOpenThreadsForRoutineDocument({
      routineId,
      key: routineDocumentKey,
      documentId: doc.id,
      nextRevisionId: doc.latestRevisionId,
      nextRevisionNumber: doc.latestRevisionNumber,
      nextBody: doc.body,
    });
    const actor = getActorInfo(req);
    for (const remap of remapped) {
      await logActivity(db, {
        companyId: doc.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "routine.document_annotation_remapped",
        entityType: "routine",
        entityId: routineId,
        details: {
          key: doc.key,
          documentKey: doc.key,
          documentId: doc.id,
          threadId: remap.thread.id,
          revisionNumber: doc.latestRevisionNumber,
          anchorState: remap.thread.anchorState,
          anchorConfidence: remap.thread.anchorConfidence,
          snapshotId: remap.snapshot.id,
        },
      });
    }
  }

  async function assertBoardCanAssignTasks(req: Request, companyId: string) {
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board") return;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    const allowed = await access.canUser(companyId, req.actor.userId, "tasks:assign");
    if (!allowed) {
      throw forbidden("Missing permission: tasks:assign");
    }
  }

  async function canChangeResponsibleUser(req: Request, companyId: string) {
    if (req.actor.type !== "board") return false;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return true;
    // Match assertCompanyAccess's write restrictions even on this GET route.
    if (Array.isArray(req.actor.memberships)) {
      const membership = req.actor.memberships.find((item) => item.companyId === companyId);
      if (!membership || membership.status !== "active" || membership.membershipRole === "viewer") return false;
    }
    return access.canUser(companyId, req.actor.userId, "tasks:assign");
  }

  async function assertCanManageCompanyRoutine(req: Request, companyId: string, assigneeAgentId?: string | null) {
    assertCompanyAccess(req, companyId);
    if (req.actor.type === "board") return;
    if (req.actor.type !== "agent" || !req.actor.agentId) throw unauthorized();
    await assertAgentCanMutateRoutines(db, req, companyId);
    if (assigneeAgentId === req.actor.agentId) return;
    if (
      assigneeAgentId &&
      (await isDirectSubordinateAgent(db, companyId, req.actor.agentId, assigneeAgentId))
    ) {
      const person = await agentPersonInCompany(db, req, companyId);
      if (
        person &&
        (person.role === "owner" ||
          person.role === "admin" ||
          (await access.canUser(companyId, person.userId, "tasks:assign")))
      ) {
        return;
      }
    }
    throw forbidden("Agents can only manage routines assigned to themselves");
  }

  /**
   * The person an agent acts for on this routine: the person who directed its
   * run, when that person is responsible for the routine. Null otherwise.
   */
  async function agentActsForRoutinePerson(req: Request, routine: { companyId: string; responsibleUserId: string | null }) {
    const person = await agentPersonInCompany(db, req, routine.companyId);
    return person && routine.responsibleUserId === person.userId ? person.userId : null;
  }

  /**
   * What a person needs tasks:assign for (who runs a routine, turning it on,
   * its schedule): an agent may do it on a routine it runs and keeps running,
   * and on any other only when the person it acts for may assign tasks.
   */
  async function assertAgentCanAssign(
    req: Request,
    routine: { companyId: string; responsibleUserId: string | null; assigneeAgentId?: string | null },
    runsIt: boolean,
    nextAssigneeAgentId?: string | null,
  ) {
    if (req.actor.type !== "agent" || runsIt) return;
    const actsFor = await agentActsForRoutinePerson(req, routine);
    if (actsFor && (await access.canUser(routine.companyId, actsFor, "tasks:assign"))) {
      return;
    }
    if (
      routine.assigneeAgentId &&
      req.actor.agentId &&
      (routine.assigneeAgentId === req.actor.agentId ||
        (await isDirectSubordinateAgent(db, routine.companyId, req.actor.agentId, routine.assigneeAgentId)))
    ) {
      const replacementAllowed =
        nextAssigneeAgentId === undefined ||
        nextAssigneeAgentId === null ||
        nextAssigneeAgentId === req.actor.agentId ||
        (await isDirectSubordinateAgent(db, routine.companyId, req.actor.agentId, nextAssigneeAgentId));
      if (replacementAllowed) {
        const person = await agentPersonInCompany(db, req, routine.companyId);
        if (
          person &&
          (person.role === "owner" ||
            person.role === "admin" ||
            (await access.canUser(routine.companyId, person.userId, "tasks:assign")))
        ) {
          return;
        }
      }
    }
    throw forbidden("Agents can change who runs a routine, turn it on or change its schedule only on routines they run, unless the person they act for may assign tasks");
  }

  async function assertAgentCanManageRoutineTarget(
    req: Request,
    routine: {
      companyId: string;
      assigneeAgentId: string | null;
      responsibleUserId: string | null;
      ownerTeamId: string | null;
    },
  ) {
    const isOwnerTeamMember = await isRequestRoutineOwnerTeamMember(
      db,
      svc,
      req,
      routine.companyId,
      routine.ownerTeamId,
    );
    // An agent manages its own routines, those of direct-report subordinates when
    // directed by an authorized person (owner/admin or tasks:assign), those of the
    // person its run works for, and team-owned routines where both the agent and
    // responsible user belong to the team.
    if (
      routine.assigneeAgentId !== req.actor.agentId &&
      !isOwnerTeamMember &&
      !(await agentActsForRoutinePerson(req, routine))
    ) {
      let canManageSubordinate = false;
      if (
        routine.assigneeAgentId &&
        (await isDirectSubordinateAgent(db, routine.companyId, req.actor.agentId!, routine.assigneeAgentId))
      ) {
        const person = await agentPersonInCompany(db, req, routine.companyId);
        canManageSubordinate = Boolean(
          person &&
            (person.role === "owner" ||
              person.role === "admin" ||
              (await access.canUser(routine.companyId, person.userId, "tasks:assign"))),
        );
      }
      if (!canManageSubordinate) {
        throw forbidden("Agents can only manage routines assigned to themselves, or routines the person they work for is responsible for");
      }
    }
  }

  async function assertCanManageExistingRoutine(req: Request, routineId: string) {
    const routine = await svc.get(routineId);
    if (!routine || !hasCompanyAccess(req, routine.companyId)) return null;
    if (!(await canRequestAccessRoutine(db, svc, req, routine))) return null;
    assertCompanyAccess(req, routine.companyId);
    if (req.actor.type === "board") return routine;
    if (req.actor.type !== "agent" || !req.actor.agentId) throw unauthorized();
    await assertAgentCanMutateRoutines(db, req, routine.companyId);
    await assertAgentCanManageRoutineTarget(req, routine);
    return routine;
  }

  async function assertCanTriggerExistingRoutine(req: Request, routineId: string) {
    const routine = await svc.get(routineId);
    if (!routine || !hasCompanyAccess(req, routine.companyId)) return null;
    if (!(await canRequestAccessRoutine(db, svc, req, routine))) return null;
    assertCompanyAccess(req, routine.companyId);
    if (req.actor.type === "board") return { routine, resolvedTrust: undefined };
    if (req.actor.type !== "agent" || !req.actor.agentId) throw unauthorized();
    const trust = await resolveAgentRequestTrust(db, req, routine.companyId);
    if (trust.kind === "standard") {
      await assertAgentCanManageRoutineTarget(req, routine);
    }
    return { routine, resolvedTrust: trust };
  }

  async function canRestoreRoutine(
    req: Request,
    routine: { companyId: string; assigneeAgentId: string | null; responsibleUserId: string | null },
  ): Promise<boolean> {
    if (!hasCompanyAccess(req, routine.companyId)) return false;
    if (req.actor.type === "board") {
      return canChangeResponsibleUser(req, routine.companyId);
    }
    if (req.actor.type === "agent" && req.actor.agentId) {
      if (routine.assigneeAgentId === req.actor.agentId) return true;
      const actsFor = await agentActsForRoutinePerson(req, routine);
      return Boolean(actsFor && (await access.canUser(routine.companyId, actsFor, "tasks:assign")));
    }
    return false;
  }

  async function assertCanManageRoutinePrivacy(
    req: Request,
    res: Response,
    routine: {
      companyId: string;
      responsibleUserId?: string | null;
      createdByUserId?: string | null;
      ownerTeamId?: string | null;
    },
  ): Promise<boolean> {
    const actor = req.actor;
    if (actor.type === "board" && actor.userId) {
      if (actor.source === "local_implicit" || actor.isInstanceAdmin) return true;
      if (actor.userId === routine.responsibleUserId || actor.userId === routine.createdByUserId) return true;
      const instanceAdmin = actor.source !== "cloud_tenant"
        && !actor.ignoreInstanceAdmin
        && actor.isInstanceAdmin !== false
        && await db.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
          .where(and(eq(instanceUserRoles.userId, actor.userId), eq(instanceUserRoles.role, "instance_admin")))
          .limit(1)
          .then((rows) => rows.length > 0);
      if (instanceAdmin) return true;
      const membership = await db.select({ role: companyMemberships.membershipRole }).from(companyMemberships)
        .where(and(
          eq(companyMemberships.companyId, routine.companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, actor.userId),
          eq(companyMemberships.status, "active"),
        ))
        .limit(1);
      if (["owner", "admin"].includes(membership[0]?.role ?? "")) return true;
      if (routine.ownerTeamId) {
        const teamLead = await db.select({ id: teamMembers.id }).from(teamMembers)
          .where(and(
            eq(teamMembers.companyId, routine.companyId),
            eq(teamMembers.teamId, routine.ownerTeamId),
            eq(teamMembers.subjectType, "user"),
            eq(teamMembers.subjectId, actor.userId),
            eq(teamMembers.role, "lead"),
          ))
          .limit(1)
          .then((rows) => rows.length > 0);
        if (teamLead) return true;
      }
    }
    res.status(403).json({ error: "Only the routine owner or a company admin can manage routine privacy" });
    return false;
  }

  async function enrichRoutineAccessMembers(
    rows: Array<typeof routineAccessMembers.$inferSelect>,
  ): Promise<RoutineAccessMember[]> {
    if (rows.length === 0) return [];
    const agentIds = rows.filter((row) => row.subjectType === "agent").map((row) => row.subjectId);
    const userIds = rows.filter((row) => row.subjectType === "user").map((row) => row.subjectId);
    const teamIds = rows.filter((row) => row.subjectType === "team").map((row) => row.subjectId);
    const [agentRows, userRows, teamRows, teamCountRows] = await Promise.all([
      agentIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: agents.id, name: agents.name }).from(agents).where(inUuidArray(agents.id, agentIds)),
      userIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: authUsers.id, name: authUsers.name, email: authUsers.email, image: authUsers.image })
            .from(authUsers)
            .where(inTextArray(authUsers.id, userIds)),
      teamIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: teams.id, name: teams.name }).from(teams).where(inUuidArray(teams.id, teamIds)),
      teamIds.length === 0
        ? Promise.resolve([])
        : db.select({ teamId: teamMembers.teamId, count: sql<number>`count(*)::int` })
            .from(teamMembers)
            .where(inUuidArray(teamMembers.teamId, teamIds))
            .groupBy(teamMembers.teamId),
    ]);
    const agentsById = new Map(agentRows.map((row) => [row.id, row]));
    const usersById = new Map(userRows.map((row) => [row.id, row]));
    const teamsById = new Map(teamRows.map((row) => [row.id, row]));
    const teamCountsById = new Map(teamCountRows.map((row) => [row.teamId, Number(row.count)]));
    return rows.map((row) => {
      const subjectType = row.subjectType as RoutineAccessMemberSubjectType;
      const agent = subjectType === "agent" ? agentsById.get(row.subjectId) : null;
      const user = subjectType === "user" ? usersById.get(row.subjectId) : null;
      const team = subjectType === "team" ? teamsById.get(row.subjectId) : null;
      return {
        id: row.id,
        companyId: row.companyId,
        routineId: row.routineId,
        subjectType,
        subjectId: row.subjectId,
        displayName: agent?.name ?? user?.name ?? user?.email ?? team?.name ?? "Unknown",
        avatarUrl: user?.image ?? null,
        ...(subjectType === "team" ? { memberCount: teamCountsById.get(row.subjectId) ?? 0 } : {}),
        createdAt: row.createdAt,
      };
    });
  }

  const recordRoutineRevisionCreated = (
    req: Request,
    input: Parameters<typeof logRoutineRevisionCreated>[2],
  ) => logRoutineRevisionCreated(db, req, input);

  router.get("/companies/:companyId/routines", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const { q, unfiled, view, ...filters } = listRoutinesQuerySchema.parse(req.query);
    // The responsibility filters read filed work, which is part of the Responsibilities experiment.
    if ((filters.responsibilityId || unfiled === "true")
      && (await experimentSettings(db).getExperimental()).enableResponsibilities !== true) {
      throw responsibilitiesDisabledError();
    }
    const ownerUserId = filters.responsibilityId || unfiled === "true" ? await dashboardOwner(db, req, companyId) : undefined;
    const listFilters: {
      projectId?: string;
      ownerTeamId?: string;
      allowedProjectIds?: string[];
      status?: RoutineStatus;
      assigneeAgentId?: string;
      responsibleUserId?: string;
      responsibilityId?: string;
      ownerUserId?: string;
      query?: string;
      unfiled?: boolean;
      visibilityActor?: Awaited<ReturnType<typeof resolveRoutineVisibilityActor>>;
    } = {
      ...filters,
      ownerUserId,
      ...(q ? { query: q } : {}),
      ...(unfiled === "true" ? { unfiled: true } : {}),
      ...(typeof svc.canActorAccessRoutine === "function"
        ? { visibilityActor: await resolveRoutineVisibilityActor(db, req, companyId) }
        : {}),
    };
    if (req.actor.type === "agent") {
      const trust = await resolveAgentRequestTrust(db, req, companyId);
      if (trust.kind !== "standard") {
        if (trust.kind !== "low_trust_review" || !req.actor.agentId) {
          res.json([]);
          return;
        }
        const allowedProjectIds = trust.boundary.projectIds ?? [];
        if (allowedProjectIds.length === 0) {
          res.json([]);
          return;
        }
        if (listFilters.assigneeAgentId && listFilters.assigneeAgentId !== req.actor.agentId) {
          res.json([]);
          return;
        }
        if (listFilters.projectId && !allowedProjectIds.includes(listFilters.projectId)) {
          res.json([]);
          return;
        }
        listFilters.assigneeAgentId = req.actor.agentId;
        listFilters.allowedProjectIds = allowedProjectIds;
      }
    }
    if (view === "autocomplete") {
      const result = await svc.listAutocomplete(companyId, listFilters);
      res.json(result);
      return;
    }
    const result = await svc.list(companyId, { ...listFilters, ...(view ? { view } : {}) });
    res.json(result);
  });

  router.post("/companies/:companyId/routines", validate(createRoutineSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertBoardCanAssignTasks(req, companyId);
    await assertCanManageCompanyRoutine(req, companyId, req.body.assigneeAgentId);
    if (req.actor.type === "agent" && req.body.env !== undefined) {
      throw forbidden("Agents cannot configure routine environment variables");
    }
    assertNoAgentHostWorkspaceCommandMutation(
      req,
      collectIssueWorkspaceCommandPaths({
        assigneeAdapterOverrides: req.body.assigneeAdapterOverrides,
      }),
    );
    const created = await svc.create(companyId, req.body, {
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
      userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      ...(req.actor.type === "agent" ? { actorResponsibleUserId: req.actor.onBehalfOfUserId ?? null } : {}),
      runId: req.actor.runId ?? null,
    });
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "routine.created",
      entityType: "routine",
      entityId: created.id,
      details: { title: created.title, assigneeAgentId: created.assigneeAgentId },
    });
    const telemetryClient = getTelemetryClient();
    if (telemetryClient) {
      trackRoutineCreated(telemetryClient);
    }
    await recordRoutineRevisionCreated(req, {
      companyId,
      routineId: created.id,
      routineTitle: created.title,
      revisionId: created.latestRevisionId,
      revisionNumber: created.latestRevisionNumber,
      previousRevisionId: null,
      previousRevisionNumber: null,
      changeSummary: "Created routine",
      triggerCount: 0,
    });
    const configurationWarnings = req.body.env !== undefined
      ? protectedEnvironmentKeyWarnings(await listProtectedEnvironmentKeyHolders(db), req.body.env, "env") : [];
    res.status(201).json({ ...created, ...(configurationWarnings.length ? { configurationWarnings } : {}) });
  });

  router.get("/routines/:id", async (req, res) => {
    const id = req.params.id as string;
    if (typeof svc.hydrateDetail === "function") {
      const routine = await getAccessibleResource(req, res, svc.get(id), "Routine not found");
      if (!routine) return;
      if (
        !(await isRoutineReadableByRequest(db, req, routine)) ||
        !(await canRequestAccessRoutine(db, svc, req, routine))
      ) {
        res.status(404).json({ error: "Routine not found" });
        return;
      }
      const [detail, allowedToChangeResponsibleUser] = await Promise.all([
        svc.hydrateDetail(routine),
        canChangeResponsibleUser(req, routine.companyId),
      ]);
      res.json({ ...detail, canChangeResponsibleUser: allowedToChangeResponsibleUser });
      return;
    }
    const detail = await getAccessibleResource(req, res, svc.getDetail(id), "Routine not found");
    if (!detail) return;
    if (
      !(await isRoutineReadableByRequest(db, req, detail)) ||
      !(await canRequestAccessRoutine(db, svc, req, {
        id: detail.id,
        companyId: detail.companyId,
        visibility: detail.visibility ?? "open",
        ownerTeamId: detail.ownerTeamId ?? null,
        projectId: detail.projectId,
        responsibleUserId: detail.responsibleUserId,
        createdByUserId: detail.createdByUserId,
        assigneeAgentId: detail.assigneeAgentId,
        createdByAgentId: detail.createdByAgentId,
      }))
    ) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    res.json({ ...detail, canChangeResponsibleUser: await canChangeResponsibleUser(req, detail.companyId) });
  });

  router.get("/routines/:id/revisions", async (req, res) => {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const revisions = await svc.listRevisionsForRoutine(routine);
    res.json(revisions);
  });

  router.get("/routines/:id/revisions/:revisionId/diff", async (req, res) => {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const rawBaseRevisionId = typeof req.query.baseRevisionId === "string" && req.query.baseRevisionId.trim().length > 0
      ? req.query.baseRevisionId.trim()
      : null;
    const [diff, canRestore] = await Promise.all([
      svc.getRevisionDiffForRoutine(routine, req.params.revisionId as string, rawBaseRevisionId),
      canRestoreRoutine(req, routine),
    ]);
    const payload: RoutineRevisionDiffResponse = {
      routine: {
        id: routine.id,
        companyId: routine.companyId,
        title: routine.title,
        status: routine.status as RoutineStatus,
        latestRevisionId: routine.latestRevisionId,
        latestRevisionNumber: routine.latestRevisionNumber,
        canRestore,
      },
      baseRevision: diff.baseRevision,
      targetRevision: diff.targetRevision,
      lookups: diff.lookups,
    };
    res.json(payload);
  });

  router.get("/routines/:id/description/annotations", async (req, res) => {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const status = req.query.status === "resolved" || req.query.status === "all" ? req.query.status : "open";
    const threads = await documentAnnotationsSvc.listThreadsForRoutineDocument(routine.id, routineDocumentKey, {
      status,
      includeComments: parseBooleanQuery(req.query.includeComments),
      viewer: annotationReactionViewer(req),
    });
    res.json(threads);
  });

  router.get("/routines/:id/description/annotations/:threadId", async (req, res) => {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const thread = await documentAnnotationsSvc.getThreadForRoutineDocument(
      routine.id,
      routineDocumentKey,
      req.params.threadId as string,
      annotationReactionViewer(req),
    );
    if (!thread) {
      res.status(404).json({ error: "Annotation thread not found" });
      return;
    }
    res.json(thread);
  });

  router.post(
    "/routines/:id/description/annotations",
    validate(createDocumentAnnotationThreadSchema),
    async (req, res) => {
      const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
      if (!routine) {
        res.status(404).json({ error: "Routine not found" });
        return;
      }
      const { actor, annotationActor } = annotationActorInput(req);
      const thread = await documentAnnotationsSvc.createRoutineThread(
        routine.id,
        routineDocumentKey,
        req.body,
        annotationActor,
      );
      const firstComment = thread.comments[0];
      await logActivity(db, {
        companyId: routine.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "routine.document_annotation_thread_created",
        entityType: "routine",
        entityId: routine.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          commentId: firstComment?.id ?? null,
          revisionNumber: thread.currentRevisionNumber,
          quote: thread.selectedText.slice(0, 240),
        },
      });
      res.status(201).json(thread);
    },
  );

  router.post(
    "/routines/:id/description/annotations/:threadId/comments",
    validate(createDocumentAnnotationCommentSchema),
    async (req, res) => {
      const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
      if (!routine) {
        res.status(404).json({ error: "Routine not found" });
        return;
      }
      const { actor, annotationActor } = annotationActorInput(req);
      const comment = await documentAnnotationsSvc.addRoutineComment(
        routine.id,
        routineDocumentKey,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await logActivity(db, {
        companyId: routine.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "routine.document_annotation_comment_added",
        entityType: "routine",
        entityId: routine.id,
        details: {
          key: routineDocumentKey,
          documentKey: routineDocumentKey,
          threadId: comment.threadId,
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
        },
      });
      res.status(201).json(comment);
    },
  );

  router.patch(
    "/routines/:id/description/annotations/:threadId",
    validate(updateDocumentAnnotationThreadSchema),
    async (req, res) => {
      const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
      if (!routine) {
        res.status(404).json({ error: "Routine not found" });
        return;
      }
      const { actor, annotationActor } = annotationActorInput(req);
      const thread = await documentAnnotationsSvc.updateRoutineThread(
        routine.id,
        routineDocumentKey,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await logActivity(db, {
        companyId: routine.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: thread.status === "resolved"
          ? "routine.document_annotation_thread_resolved"
          : "routine.document_annotation_thread_reopened",
        entityType: "routine",
        entityId: routine.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          status: thread.status,
        },
      });
      res.json(thread);
    },
  );

  async function setRoutineAnnotationCommentReaction(req: Request, res: Response, present: boolean) {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const reactionParsed = documentAnnotationCommentReactionSchema.safeParse(req.params.reaction);
    if (!reactionParsed.success) {
      res.status(400).json({ error: "Invalid reaction", details: reactionParsed.error.issues });
      return;
    }
    const { actor, annotationActor } = annotationActorInput(req);
    const result = await documentAnnotationsSvc.setCommentReaction({
      target: { kind: "routine", routineId: routine.id, key: routineDocumentKey },
      threadId: req.params.threadId as string,
      commentId: req.params.commentId as string,
      reaction: reactionParsed.data,
      present,
      actor: annotationActor,
    });
    if (result.changed) {
      await logActivity(db, {
        companyId: routine.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: present
          ? "routine.document_annotation_comment_reaction_added"
          : "routine.document_annotation_comment_reaction_removed",
        entityType: "routine",
        entityId: routine.id,
        details: {
          key: routineDocumentKey,
          documentKey: routineDocumentKey,
          documentId: result.thread.documentId,
          threadId: result.thread.id,
          commentId: result.comment.id,
          reaction: reactionParsed.data,
        },
      });
    }
    res.json(result.comment);
  }

  router.put(
    "/routines/:id/description/annotations/:threadId/comments/:commentId/reactions/:reaction",
    async (req, res) => setRoutineAnnotationCommentReaction(req, res, true),
  );

  router.delete(
    "/routines/:id/description/annotations/:threadId/comments/:commentId/reactions/:reaction",
    async (req, res) => setRoutineAnnotationCommentReaction(req, res, false),
  );

  router.patch("/routines/:id", validate(updateRoutineSchema), async (req, res) => {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const visibilityWillChange =
      req.body.visibility !== undefined &&
      req.body.visibility !== routine.visibility;
    const ownerTeamWillChange =
      req.body.ownerTeamId !== undefined &&
      req.body.ownerTeamId !== routine.ownerTeamId;
    const responsibleUserWillChange =
      req.body.responsibleUserId !== undefined &&
      req.body.responsibleUserId !== routine.responsibleUserId;
    const assigneeWillChange =
      req.body.assigneeAgentId !== undefined &&
      req.body.assigneeAgentId !== routine.assigneeAgentId;
    const isOrWillBePrivate =
      routine.visibility === "private" || req.body.visibility === "private";
    if (
      visibilityWillChange ||
      (isOrWillBePrivate && (ownerTeamWillChange || responsibleUserWillChange || assigneeWillChange))
    ) {
      assertBoard(req);
      if (!(await assertCanManageRoutinePrivacy(req, res, routine))) return;
    }
    if (ownerTeamWillChange && req.body.ownerTeamId) {
      await teamService(db).assertTeamGrantAllowed({
        companyId: routine.companyId,
        teamId: req.body.ownerTeamId,
        actor: req.actor,
        target: { resourceType: "routine", resourceId: routine.id },
      });
    }
    if (req.body.responsibleUserId !== undefined) {
      if (req.actor.type !== "board") {
        throw forbidden("Only people can change routine responsibility");
      }
      await assertBoardCanAssignTasks(req, routine.companyId);
    }
    if (req.actor.type === "agent" && req.body.env !== undefined) {
      throw forbidden("Agents cannot configure routine environment variables");
    }
    assertNoAgentHostWorkspaceCommandMutation(
      req,
      collectIssueWorkspaceCommandPaths({
        assigneeAdapterOverrides: req.body.assigneeAdapterOverrides,
      }),
    );
    if (assigneeWillChange) {
      await assertBoardCanAssignTasks(req, routine.companyId);
      // Taking a routine from another agent, or handing one on, is an assignment the person must be allowed to make.
      await assertAgentCanAssign(req, routine, false, req.body.assigneeAgentId ?? null);
      // Fast pre-check; svc.update re-enforces this against locked.env and locked.assigneeAgentId under FOR UPDATE.
      if (
        req.actor.type === "agent" &&
        routine.env &&
        typeof routine.env === "object" &&
        Object.keys(routine.env).length > 0
      ) {
        throw forbidden("Agents cannot reassign routines with environment variables");
      }
    }
    const statusWillActivate =
      req.body.status !== undefined &&
      req.body.status === "active" &&
      routine.status !== "active";
    if (statusWillActivate || req.body.schedule !== undefined) {
      await assertBoardCanAssignTasks(req, routine.companyId);
      await assertAgentCanAssign(
        req,
        routine,
        routine.assigneeAgentId === req.actor.agentId && !assigneeWillChange,
        assigneeWillChange ? (req.body.assigneeAgentId ?? null) : undefined,
      );
    }
    const actsFor = req.actor.type === "agent" ? await agentActsForRoutinePerson(req, routine) : null;
    const updated = await svc.update(routine.id, req.body, {
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
      userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      runId: req.actor.runId ?? null,
    });
    if (
      visibilityWillChange &&
      req.body.visibility === "private" &&
      req.actor.type === "board" &&
      req.actor.userId &&
      req.actor.userId !== routine.responsibleUserId &&
      req.actor.userId !== routine.createdByUserId
    ) {
      await db
        .insert(routineAccessMembers)
        .values({
          companyId: routine.companyId,
          routineId: routine.id,
          subjectType: "user",
          subjectId: req.actor.userId,
        })
        .onConflictDoNothing();
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: routine.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "routine.updated",
      entityType: "routine",
      entityId: routine.id,
      details: {
        title: updated?.title ?? routine.title,
        ...(actsFor ? { onBehalfOfUserId: actsFor } : {}),
        ...(visibilityWillChange ? {
          previousVisibility: routine.visibility,
          visibility: req.body.visibility,
        } : {}),
        ...(req.body.responsibleUserId !== undefined ? {
          previousResponsibleUserId: updated?.previousResponsibleUserId,
          responsibleUserId: updated?.responsibleUserId,
        } : {}),
      },
    });
    const prevRevisionId =
      updated && "previousRevisionId" in updated && updated.previousRevisionId !== undefined
        ? updated.previousRevisionId
        : routine.latestRevisionId;
    const prevRevisionNumber =
      updated && "previousRevisionNumber" in updated && updated.previousRevisionNumber !== undefined
        ? updated.previousRevisionNumber
        : routine.latestRevisionNumber;
    if (updated && updated.latestRevisionId !== prevRevisionId) {
      await remapRoutineDescriptionAnnotations(req, routine.id);
      await recordRoutineRevisionCreated(req, {
        companyId: routine.companyId,
        routineId: routine.id,
        routineTitle: updated.title,
        revisionId: updated.latestRevisionId,
        revisionNumber: updated.latestRevisionNumber,
        previousRevisionId: prevRevisionId,
        previousRevisionNumber: prevRevisionNumber,
        changeSummary: "Updated routine",
        triggerCount: null,
      });
    }
    if (updated) {
      const {
        previousResponsibleUserId: _previousResponsibleUserId,
        previousRevisionId: _previousRevisionId,
        previousRevisionNumber: _previousRevisionNumber,
        ...response
      } = updated;
      const configurationWarnings = req.body.env !== undefined
        ? protectedEnvironmentKeyWarnings(await listProtectedEnvironmentKeyHolders(db), req.body.env, "env") : [];
      res.json({ ...response, ...(configurationWarnings.length ? { configurationWarnings } : {}) });
    } else {
      res.json(null);
    }
  });

  router.post("/routines/:id/revisions/:revisionId/restore", async (req, res) => {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    await assertBoardCanAssignTasks(req, routine.companyId);
    // A restore can make the agent run the routine and turn it on: on a routine it does not run, the
    // person it acts for must be allowed to assign. (The service refuses any agent restore that would
    // hand the routine to another agent.)
    await assertAgentCanAssign(req, routine, routine.assigneeAgentId === req.actor.agentId);
    const expectedLatestRevisionId =
      typeof req.body?.expectedLatestRevisionId === "string" && req.body.expectedLatestRevisionId.trim().length > 0
        ? req.body.expectedLatestRevisionId.trim()
        : undefined;
    const restoreActor = {
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
      userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      runId: req.actor.runId ?? null,
      requester: req.actor,
    };
    const result = expectedLatestRevisionId
      ? await svc.restoreRevision(routine.id, req.params.revisionId as string, restoreActor, {
          expectedLatestRevisionId,
        })
      : await svc.restoreRevision(routine.id, req.params.revisionId as string, restoreActor);
    const actor = getActorInfo(req);
    const sourceIssueId = await resolveRoutineSourceIssueId(db, req, routine.companyId);
    const {
      previousRevisionId: restoredPrevRevisionId,
      previousRevisionNumber: restoredPrevRevisionNumber,
      ...restoreResponse
    } = result;
    await logActivity(db, {
      companyId: routine.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      ...(sourceIssueId ? { issueId: sourceIssueId } : {}),
      action: "routine.revision_restored",
      entityType: "routine",
      entityId: routine.id,
      details: {
        revisionId: result.revision.id,
        revisionNumber: result.revision.revisionNumber,
        previousRevisionId: restoredPrevRevisionId ?? routine.latestRevisionId,
        previousRevisionNumber: restoredPrevRevisionNumber ?? routine.latestRevisionNumber,
        routineTitle: result.routine.title,
        sourceIssueId,
        restoredFromRevisionId: result.restoredFromRevisionId,
        restoredFromRevisionNumber: result.restoredFromRevisionNumber,
        triggerCount: result.revision.snapshot.triggers.length,
      },
    });
    await remapRoutineDescriptionAnnotations(req, routine.id);
    res.json(restoreResponse);
  });

  router.get("/routines/:id/runs", async (req, res) => {
    const routine = await getAccessibleResource(req, res, svc.get(req.params.id as string), "Routine not found");
    if (!routine) return;
    if (
      !(await isRoutineReadableByRequest(db, req, routine)) ||
      !(await canRequestAccessRoutine(db, svc, req, routine))
    ) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const limit = Number(req.query.limit ?? 50);
    const result = await svc.listRunsForRoutine(routine, Number.isFinite(limit) ? limit : 50);
    res.json(result);
  });

  router.post("/routines/:id/triggers", validate(createRoutineTriggerSchema), async (req, res) => {
    const routine = await assertCanManageExistingRoutine(req, req.params.id as string);
    if (!routine) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    await assertBoardCanAssignTasks(req, routine.companyId);
    await assertAgentCanAssign(req, routine, routine.assigneeAgentId === req.actor.agentId);
    // A standing check runs on its agent's heartbeat wake-ups, which only
    // happens while the responsibilities experiment is on.
    if (req.body.kind === "heartbeat" && (await instanceSettingsService(db).getExperimental()).enableResponsibilities !== true) {
      throw unprocessable("Standing checks are not enabled", { code: "standing_checks_not_enabled" });
    }
    const created = await svc.createTrigger(routine.id, req.body, {
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
      userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      runId: req.actor.runId ?? null,
      requester: req.actor,
    });
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: routine.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "routine.trigger_created",
      entityType: "routine_trigger",
      entityId: created.trigger.id,
      details: { routineId: routine.id, kind: created.trigger.kind },
    });
    const {
      previousRevisionId: createdTriggerPrevRevisionId,
      previousRevisionNumber: createdTriggerPrevRevisionNumber,
      ...createdTriggerResponse
    } = created;
    await recordRoutineRevisionCreated(req, {
      companyId: routine.companyId,
      routineId: routine.id,
      routineTitle: routine.title,
      revisionId: created.revision.id,
      revisionNumber: created.revision.revisionNumber,
      previousRevisionId: createdTriggerPrevRevisionId ?? routine.latestRevisionId,
      previousRevisionNumber: createdTriggerPrevRevisionNumber ?? routine.latestRevisionNumber,
      changeSummary: created.revision.changeSummary,
      triggerCount: created.revision.snapshot.triggers.length,
    });
    res.status(201).json(createdTriggerResponse);
  });

  router.patch("/routine-triggers/:id", validate(updateRoutineTriggerSchema), async (req, res) => {
    const trigger = await svc.getTrigger(req.params.id as string);
    if (!trigger) {
      res.status(404).json({ error: "Routine trigger not found" });
      return;
    }
    const routine = await assertCanManageExistingRoutine(req, trigger.routineId);
    if (!routine) {
      res.status(404).json({ error: "Routine trigger not found" });
      return;
    }
    await assertBoardCanAssignTasks(req, routine.companyId);
    await assertAgentCanAssign(req, routine, routine.assigneeAgentId === req.actor.agentId);
    const updated = await svc.updateTrigger(trigger.id, req.body, {
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
      userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      runId: req.actor.runId ?? null,
    });
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: routine.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: triggerUpdateActivityAction(req.body),
      entityType: "routine",
      entityId: routine.id,
      details: { triggerId: trigger.id, kind: updated?.trigger.kind ?? trigger.kind },
    });
    if (updated) {
      await recordRoutineRevisionCreated(req, {
        companyId: routine.companyId,
        routineId: routine.id,
        routineTitle: routine.title,
        revisionId: updated.revision.id,
        revisionNumber: updated.revision.revisionNumber,
        previousRevisionId: updated.previousRevisionId ?? routine.latestRevisionId,
        previousRevisionNumber: updated.previousRevisionNumber ?? routine.latestRevisionNumber,
        changeSummary: updated.revision.changeSummary,
        triggerCount: updated.revision.snapshot.triggers.length,
      });
    }
    res.json(updated?.trigger ?? null);
  });

  router.delete("/routine-triggers/:id", async (req, res) => {
    const trigger = await svc.getTrigger(req.params.id as string);
    if (!trigger) {
      res.status(404).json({ error: "Routine trigger not found" });
      return;
    }
    const routine = await assertCanManageExistingRoutine(req, trigger.routineId);
    if (!routine) {
      res.status(404).json({ error: "Routine trigger not found" });
      return;
    }
    // Removing a schedule changes when the routine runs, like changing it.
    await assertAgentCanAssign(req, routine, routine.assigneeAgentId === req.actor.agentId);
    const deleted = await svc.deleteTrigger(trigger.id, {
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
      userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
      runId: req.actor.runId ?? null,
    });
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: routine.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "routine.trigger_deleted",
      entityType: "routine_trigger",
      entityId: trigger.id,
      details: { routineId: routine.id, kind: trigger.kind },
    });
    if (deleted.revision) {
      await recordRoutineRevisionCreated(req, {
        companyId: routine.companyId,
        routineId: routine.id,
        routineTitle: routine.title,
        revisionId: deleted.revision.id,
        revisionNumber: deleted.revision.revisionNumber,
        previousRevisionId: deleted.previousRevisionId ?? routine.latestRevisionId,
        previousRevisionNumber: deleted.previousRevisionNumber ?? routine.latestRevisionNumber,
        changeSummary: deleted.revision.changeSummary,
        triggerCount: deleted.revision.snapshot.triggers.length,
      });
    }
    res.status(204).end();
  });

  router.post(
    "/routine-triggers/:id/rotate-secret",
    validate(rotateRoutineTriggerSecretSchema),
    async (req, res) => {
      const trigger = await svc.getTrigger(req.params.id as string);
      if (!trigger) {
        res.status(404).json({ error: "Routine trigger not found" });
        return;
      }
      const routine = await assertCanManageExistingRoutine(req, trigger.routineId);
      if (!routine) {
        res.status(404).json({ error: "Routine trigger not found" });
        return;
      }
      const rotated = await svc.rotateTriggerSecret(trigger.id, {
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
        runId: req.actor.runId ?? null,
        requester: req.actor,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: routine.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "routine.trigger_secret_rotated",
        entityType: "routine_trigger",
        entityId: trigger.id,
        details: { routineId: routine.id },
      });
      const {
        previousRevisionId: rotatedPrevRevisionId,
        previousRevisionNumber: rotatedPrevRevisionNumber,
        ...rotatedResponse
      } = rotated;
      await recordRoutineRevisionCreated(req, {
        companyId: routine.companyId,
        routineId: routine.id,
        routineTitle: routine.title,
        revisionId: rotated.revision.id,
        revisionNumber: rotated.revision.revisionNumber,
        previousRevisionId: rotatedPrevRevisionId ?? routine.latestRevisionId,
        previousRevisionNumber: rotatedPrevRevisionNumber ?? routine.latestRevisionNumber,
        changeSummary: rotated.revision.changeSummary,
        triggerCount: rotated.revision.snapshot.triggers.length,
      });
      res.json(rotatedResponse);
    },
  );

  router.post(
    "/routine-triggers/:id/rotate-public-id",
    validate(rotateRoutineTriggerPublicIdSchema),
    async (req, res) => {
      const trigger = await svc.getTrigger(req.params.id as string);
      if (!trigger) {
        res.status(404).json({ error: "Routine trigger not found" });
        return;
      }
      const routine = await assertCanManageExistingRoutine(req, trigger.routineId);
      if (!routine) {
        res.status(404).json({ error: "Routine trigger not found" });
        return;
      }
      const rotated = await svc.rotateTriggerPublicId(trigger.id, {
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        userId: req.actor.type === "board" ? req.actor.userId ?? "board" : null,
        runId: req.actor.runId ?? null,
        requester: req.actor,
      });
      const actor = getActorInfo(req);
      // R1: the new URL is a credential for signingMode none, so the audit row
      // names the routine only and the URL is revealed once, in this response.
      await logActivity(db, {
        companyId: routine.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "routine.trigger_public_id_rotated",
        entityType: "routine_trigger",
        entityId: trigger.id,
        details: { routineId: routine.id },
      });
      await recordRoutineRevisionCreated(req, {
        companyId: routine.companyId,
        routineId: routine.id,
        routineTitle: routine.title,
        revisionId: rotated.revision.id,
        revisionNumber: rotated.revision.revisionNumber,
        previousRevisionId: rotated.previousRevisionId ?? routine.latestRevisionId,
        previousRevisionNumber: rotated.previousRevisionNumber ?? routine.latestRevisionNumber,
        changeSummary: rotated.revision.changeSummary,
        triggerCount: rotated.revision.snapshot.triggers.length,
      });
      res.json({
        trigger: rotated.trigger,
        secretMaterial: rotated.secretMaterial,
        revision: rotated.revision,
        previousRevisionId: rotated.previousRevisionId,
        previousRevisionNumber: rotated.previousRevisionNumber,
      });
    },
  );

  router.post("/routines/:id/run", validateIssueMutationBody(runRoutineSchema), async (req, res) => {
    const triggerTarget = await assertCanTriggerExistingRoutine(req, req.params.id as string);
    if (!triggerTarget) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const { routine, resolvedTrust } = triggerTarget;
    await assertBoardCanAssignTasks(req, routine.companyId);
    const effectiveAssigneeAgentId = req.body.assigneeAgentId ?? routine.assigneeAgentId;
    const runsRoutineSelf =
      routine.assigneeAgentId === req.actor.agentId &&
      effectiveAssigneeAgentId === req.actor.agentId;
    // Starting another agent's routine starts that agent's work, as an assignment does.
    // Non-standard trust callers are enforced fail-closed inside svc.runRoutine.
    if (req.actor.type !== "agent" || resolvedTrust?.kind === "standard") {
      await assertAgentCanAssign(
        req,
        routine,
        runsRoutineSelf,
        effectiveAssigneeAgentId !== routine.assigneeAgentId ? effectiveAssigneeAgentId : undefined,
      );
    }
    if (
      req.actor.type === "agent" &&
      effectiveAssigneeAgentId !== routine.assigneeAgentId &&
      routine.env &&
      typeof routine.env === "object" &&
      Object.keys(routine.env).length > 0
    ) {
      throw forbidden("Agents cannot override assigneeAgentId on routines with environment variables");
    }
    assertNoAgentHostWorkspaceCommandMutation(
      req,
      collectIssueWorkspaceCommandPaths({
        executionWorkspaceSettings: req.body.executionWorkspaceSettings,
        assigneeAdapterOverrides: req.body.assigneeAdapterOverrides,
      }),
    );
    const visibilityActor =
      req.actor.type === "agent"
        ? await resolveRoutineVisibilityActor(db, req, routine.companyId)
        : null;
    const input = req.actor.type === "agent" ? { ...req.body, source: "manual" as const } : req.body;
    const run = await svc.runRoutine(routine.id, input, {
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
      userId: req.actor.type === "board" ? req.actor.userId ?? null : null,
      runId: req.actor.runId ?? null,
      ...(visibilityActor?.responsibleUserIds?.length
        ? { responsibleUserIds: visibilityActor.responsibleUserIds }
        : {}),
      ...(resolvedTrust ? { resolvedTrust } : {}),
    });
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: routine.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "routine.run_triggered",
      entityType: "routine_run",
      entityId: run.id,
      details: { routineId: routine.id, source: run.source, status: run.status },
    });
    res.status(202).json(run);
  });

  router.get("/routines/:id/access-members", async (req, res) => {
    const routine = await getAccessibleResource(req, res, svc.get(req.params.id as string), "Routine not found");
    if (!routine) return;
    if (
      !(await isRoutineReadableByRequest(db, req, routine)) ||
      !(await canRequestAccessRoutine(db, svc, req, routine))
    ) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    const rows = await db
      .select()
      .from(routineAccessMembers)
      .where(
        and(
          eq(routineAccessMembers.companyId, routine.companyId),
          eq(routineAccessMembers.routineId, routine.id),
        ),
      );
    res.json(await enrichRoutineAccessMembers(rows));
  });

  router.post(
    "/routines/:id/access-members",
    validate(addRoutineAccessMemberSchema),
    async (req, res) => {
      assertBoard(req);
      const routine = await getAccessibleResource(req, res, svc.get(req.params.id as string), "Routine not found");
      if (!routine) return;
      if (
        !(await isRoutineReadableByRequest(db, req, routine)) ||
        !(await canRequestAccessRoutine(db, svc, req, routine))
      ) {
        res.status(404).json({ error: "Routine not found" });
        return;
      }
      if (!(await assertCanManageRoutinePrivacy(req, res, routine))) return;
      const subjectType = req.body.subjectType as RoutineAccessMemberSubjectType;
      const subjectId = req.body.subjectId as string;
      const subjectExists = subjectType === "agent"
        ? await db.select({ id: agents.id }).from(agents)
            .where(and(eq(agents.id, subjectId), eq(agents.companyId, routine.companyId)))
            .then((rows) => rows.length > 0)
        : subjectType === "team"
          ? await db.select({ id: teams.id }).from(teams)
              .where(and(eq(teams.id, subjectId), eq(teams.companyId, routine.companyId), isNull(teams.archivedAt)))
              .then((rows) => rows.length > 0)
          : await db.select({ id: companyMemberships.id }).from(companyMemberships)
              .where(and(
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, subjectId),
                eq(companyMemberships.companyId, routine.companyId),
                eq(companyMemberships.status, "active"),
              ))
              .then((rows) => rows.length > 0);
      if (!subjectExists) {
        res.status(422).json({ error: "Routine access member must belong to this company" });
        return;
      }
      if (subjectType === "team") {
        await teamService(db).assertTeamGrantAllowed({
          companyId: routine.companyId,
          teamId: subjectId,
          actor: req.actor,
          target: { resourceType: "routine", resourceId: routine.id },
        });
      }
      await db
        .insert(routineAccessMembers)
        .values({
          companyId: routine.companyId,
          routineId: routine.id,
          subjectType,
          subjectId,
        })
        .onConflictDoNothing();
      const rows = await db
        .select()
        .from(routineAccessMembers)
        .where(
          and(
            eq(routineAccessMembers.companyId, routine.companyId),
            eq(routineAccessMembers.routineId, routine.id),
            eq(routineAccessMembers.subjectType, subjectType),
            eq(routineAccessMembers.subjectId, subjectId),
          ),
        );
      const [member] = await enrichRoutineAccessMembers(rows);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: routine.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "routine.access_member_added",
        entityType: "routine",
        entityId: routine.id,
        details: { subjectType, subjectId },
      });
      res.status(201).json(member);
    },
  );

  router.delete("/routines/:id/access-members/:memberId", async (req, res) => {
    assertBoard(req);
    const routine = await getAccessibleResource(req, res, svc.get(req.params.id as string), "Routine not found");
    if (!routine) return;
    if (
      !(await isRoutineReadableByRequest(db, req, routine)) ||
      !(await canRequestAccessRoutine(db, svc, req, routine))
    ) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    if (!(await assertCanManageRoutinePrivacy(req, res, routine))) return;
    const member = await db
      .select()
      .from(routineAccessMembers)
      .where(
        and(
          eq(routineAccessMembers.id, req.params.memberId as string),
          eq(routineAccessMembers.companyId, routine.companyId),
          eq(routineAccessMembers.routineId, routine.id),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!member) {
      res.status(404).json({ error: "Routine access member not found" });
      return;
    }
    await db.delete(routineAccessMembers).where(eq(routineAccessMembers.id, member.id));
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: routine.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "routine.access_member_removed",
      entityType: "routine",
      entityId: routine.id,
      details: { subjectType: member.subjectType, subjectId: member.subjectId },
    });
    res.json(member);
  });

  router.post("/routine-triggers/public/:publicId/fire", async (req, res) => {
    if (!req.is("application/json")) {
      throw unsupportedMediaType("Send the webhook payload with Content-Type: application/json");
    }
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      throw badRequest("Webhook payload must be a JSON object");
    }
    const idempotencyScope = req.header("x-paperclip-idempotency-scope");
    if (idempotencyScope != null && idempotencyScope !== "trigger" && idempotencyScope !== "routine") {
      throw badRequest("X-Paperclip-Idempotency-Scope must be trigger or routine");
    }
    const result = await svc.firePublicTrigger(req.params.publicId as string, {
      sourceRunToken: req.header("x-paperclip-source-run-token"),
      idempotencyScope: idempotencyScope as "trigger" | "routine" | undefined,
      authorizationHeader: req.header("authorization"),
      signatureHeader: req.header("x-paperclip-signature"),
      hubSignatureHeader: req.header("x-hub-signature-256"),
      firefliesSignatureHeader: req.header("x-hub-signature"),
      timestampHeader: req.header("x-paperclip-timestamp"),
      idempotencyKey: req.header("idempotency-key") ?? req.header("x-github-delivery"),
      rawBody: (req as { rawBody?: Buffer }).rawBody ?? null,
      payload: typeof req.body === "object" && req.body !== null ? req.body as Record<string, unknown> : null,
    });
    res.status(202).json(result);
  });

  return router;
}
