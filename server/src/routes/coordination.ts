import { Router, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { responsibilities, routines, type Db } from "@paperclipai/db";
import {
  createCoordinatedTasksSchema,
  decideRecordReviewSchema,
  inspectWorkFrontierQuerySchema,
  putDatabaseRequirementRulesSchema,
  putResponsibilityPermissionsSchema,
  putResponsibilityStandardsSchema,
  requestRecordReviewSchema,
  setRecordRequirementsSchema,
  updateRequirementSchema,
  upsertRequirementSchema,
  upsertRoutineEventTriggerSchema,
} from "@paperclipai/shared";
import { z } from "zod";
import { forbidden, notFound, unauthorized } from "../errors.js";
import { isDirectSubordinateAgent } from "../services/agent-privacy.js";
import {
  accessService,
  heartbeatService,
  issueService,
  logActivity,
  resolveRecordServiceActor,
  routineService,
} from "../services/index.js";
import {
  attachDatabaseToResponsibility,
  createCoordinatedTasks,
  decideRecordReview,
  deleteRoutineEventTrigger,
  detachDatabaseFromResponsibility,
  getRequirement,
  getResponsibilityCoordinationOverview,
  inspectWorkFrontier,
  listDatabaseRequirementRules,
  listRecordRequirements,
  listRequirements,
  listRoutineEventTriggersForRoutinesInTx,
  putDatabaseRequirementRules,
  putResponsibilityPermissions,
  putResponsibilityStandards,
  requestRecordReview,
  setRecordRequirements,
  updateRequirement,
  upsertRequirement,
  upsertRoutineEventTrigger,
} from "../services/coordination/index.js";
import type { IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import {
  agentPersonInCompany,
  assertAgentCanMutateRoutines,
  isRoutineReadableByRequest,
} from "./agent-person-authz.js";
import { assertAuthenticated, assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";

const listRequirementsQuerySchema = z.object({
  responsibilityId: z.string().uuid().optional(),
  databaseId: z.string().uuid().optional(),
  includeArchived: z
    .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
    .transform((val) => val === true || val === "true" || val === "1")
    .optional()
    .default(false),
});

export function coordinationRoutes(
  db: Db,
  opts: { heartbeat?: IssueAssignmentWakeupDeps } = {},
) {
  const router = Router();
  const heartbeat = opts.heartbeat ?? heartbeatService(db);
  const issuesSvc = issueService(db);
  const routinesSvc = routineService(db);
  const access = accessService(db);
  const checkIssueReady = async (issueId: string) =>
    (await issuesSvc.getDependencyReadiness(issueId)).isDependencyReady;

  async function assertBoardCanAssignTasks(req: Request, companyId: string) {
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board") return;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    const allowed = await access.canUser(companyId, req.actor.userId, "tasks:assign");
    if (!allowed) {
      throw forbidden("Missing permission: tasks:assign");
    }
  }

  async function agentActsForRoutinePerson(
    req: Request,
    routine: { companyId: string; responsibleUserId: string | null },
  ) {
    const person = await agentPersonInCompany(db, req, routine.companyId);
    return person && routine.responsibleUserId === person.userId ? person.userId : null;
  }

  async function assertCanManageExistingRoutine(req: Request, routineId: string) {
    const routine = await routinesSvc.get(routineId);
    if (!routine || !hasCompanyAccess(req, routine.companyId)) {
      throw notFound("Routine not found");
    }
    assertCompanyAccess(req, routine.companyId);
    if (req.actor.type === "board") return routine;
    if (req.actor.type !== "agent" || !req.actor.agentId) throw unauthorized();
    await assertAgentCanMutateRoutines(db, req, routine.companyId);
    if (
      routine.assigneeAgentId !== req.actor.agentId &&
      !(await agentActsForRoutinePerson(req, routine))
    ) {
      let canManageSubordinate = false;
      if (
        routine.assigneeAgentId &&
        (await isDirectSubordinateAgent(db, routine.companyId, req.actor.agentId, routine.assigneeAgentId))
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
        throw forbidden(
          "Agents can only manage routines assigned to themselves, or routines the person they work for is responsible for",
        );
      }
    }
    return routine;
  }

  async function assertAgentCanAssign(
    req: Request,
    routine: { companyId: string; responsibleUserId: string | null; assigneeAgentId?: string | null },
    runsIt: boolean,
  ) {
    if (req.actor.type !== "agent" || runsIt) return;
    const actsFor = await agentActsForRoutinePerson(req, routine);
    if (actsFor && (await access.canUser(routine.companyId, actsFor, "tasks:assign"))) {
      return;
    }
    if (
      routine.assigneeAgentId &&
      req.actor.agentId &&
      (await isDirectSubordinateAgent(db, routine.companyId, req.actor.agentId, routine.assigneeAgentId))
    ) {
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
    throw forbidden(
      "Agents can change routine triggers only on routines they run, unless the person they act for may assign tasks",
    );
  }

  async function logCoordActivity(
    req: Request,
    companyId: string,
    action: string,
    entityType: string,
    entityId: string,
    details: Record<string, unknown> = {},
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
      entityType,
      entityId,
      details,
    });
  }

  // ---------------------------------------------------------------------------
  // Requirements CRUD
  // ---------------------------------------------------------------------------

  router.get("/companies/:companyId/requirements", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const query = listRequirementsQuerySchema.parse(req.query);
    const items = await listRequirements(db, companyId, query, actor);
    res.json({ requirements: items });
  });

  router.post("/companies/:companyId/requirements", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = upsertRequirementSchema.parse(req.body);
    const requirement = await upsertRequirement(db, companyId, body, actor);
    await logCoordActivity(req, companyId, "coordination.requirement_upserted", "requirement", requirement.id, {
      key: requirement.key,
      title: requirement.title,
      kind: requirement.kind,
      strength: requirement.strength,
    });
    res.status(201).json({ requirement });
  });

  router.get("/companies/:companyId/requirements/:requirementId", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const requirement = await getRequirement(
      db,
      companyId,
      req.params.requirementId as string,
      actor,
    );
    res.json({ requirement });
  });

  router.patch("/companies/:companyId/requirements/:requirementId", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = updateRequirementSchema.parse(req.body);
    const requirement = await updateRequirement(
      db,
      companyId,
      req.params.requirementId as string,
      body,
      actor,
    );
    await logCoordActivity(req, companyId, "coordination.requirement_updated", "requirement", requirement.id, {
      key: requirement.key,
      fields: Object.keys(body),
    });
    res.json({ requirement });
  });

  router.delete("/companies/:companyId/requirements/:requirementId", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const requirement = await updateRequirement(
      db,
      companyId,
      req.params.requirementId as string,
      { archived: true },
      actor,
    );
    await logCoordActivity(req, companyId, "coordination.requirement_archived", "requirement", requirement.id, {
      key: requirement.key,
    });
    res.json({ requirement });
  });

  // ---------------------------------------------------------------------------
  // Standing Database Requirement Rules
  // ---------------------------------------------------------------------------

  router.get("/companies/:companyId/record-databases/:dbRef/requirement-rules", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const rules = await listDatabaseRequirementRules(
      db,
      companyId,
      req.params.dbRef as string,
      actor,
    );
    res.json({ rules });
  });

  router.put("/companies/:companyId/record-databases/:dbRef/requirement-rules", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = putDatabaseRequirementRulesSchema.parse(req.body);
    const rules = await putDatabaseRequirementRules(
      db,
      companyId,
      req.params.dbRef as string,
      body,
      actor,
    );
    await logCoordActivity(
      req,
      companyId,
      "coordination.database_requirement_rules_updated",
      "record_database",
      rules[0]?.databaseId ?? (req.params.dbRef as string),
      { ruleCount: rules.length },
    );
    res.json({ rules });
  });

  // ---------------------------------------------------------------------------
  // Record Requirements & Snapshot-Aware Reviews
  // ---------------------------------------------------------------------------

  router.get("/companies/:companyId/records/:recordId/requirements", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const items = await listRecordRequirements(
      db,
      companyId,
      req.params.recordId as string,
      actor,
    );
    res.json({ requirements: items });
  });

  router.put("/companies/:companyId/records/:recordId/requirements", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = setRecordRequirementsSchema.parse(req.body);
    const items = await setRecordRequirements(
      db,
      companyId,
      req.params.recordId as string,
      body,
      actor,
      { heartbeat, checkIssueReady },
    );
    await logCoordActivity(
      req,
      companyId,
      "coordination.record_requirements_updated",
      "record",
      req.params.recordId as string,
      { mode: body.mode, itemCount: body.items.length },
    );
    res.json({ requirements: items });
  });

  router.post("/companies/:companyId/records/:recordId/reviews/request", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = requestRecordReviewSchema.parse(req.body);
    const items = await requestRecordReview(
      db,
      companyId,
      req.params.recordId as string,
      body,
      actor,
      { heartbeat },
    );
    await logCoordActivity(
      req,
      companyId,
      "coordination.record_review_requested",
      "record",
      req.params.recordId as string,
      {
        recordRequirementIds: items.map((i) => i.id),
        note: body.note ?? null,
      },
    );
    res.json({ requirements: items });
  });

  router.post(
    "/companies/:companyId/record-requirements/:recordRequirementId/review-decision",
    async (req, res) => {
      assertAuthenticated(req);
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const actor = await resolveRecordServiceActor(db, req, companyId);
      const body = decideRecordReviewSchema.parse(req.body);
      const item = await decideRecordReview(
        db,
        companyId,
        req.params.recordRequirementId as string,
        body,
        actor,
        { heartbeat, checkIssueReady },
      );
      await logCoordActivity(
        req,
        companyId,
        "coordination.record_review_decided",
        "record_requirement",
        item.id,
        {
          recordId: item.recordId,
          requirementId: item.requirementId,
          decision: body.decision,
          note: body.note ?? null,
        },
      );
      res.json({ recordRequirement: item });
    },
  );

  // ---------------------------------------------------------------------------
  // Work Frontier & Coordinated Task Creation
  // ---------------------------------------------------------------------------

  router.get("/companies/:companyId/coordination/frontier", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const query = inspectWorkFrontierQuerySchema.parse(req.query);
    const frontier = await inspectWorkFrontier(db, companyId, query, actor);
    res.json(frontier);
  });

  router.post("/companies/:companyId/coordination/tasks", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = createCoordinatedTasksSchema.parse(req.body);
    const created = await createCoordinatedTasks(db, companyId, body, actor, { heartbeat });
    await logCoordActivity(
      req,
      companyId,
      "coordination.tasks_created",
      "company",
      companyId,
      {
        requestedCount: body.tasks.length,
        createdIssueIds: created.tasks.filter((t) => !t.deduplicated).map((t) => t.issueId),
        deduplicatedCount: created.tasks.filter((t) => t.deduplicated).length,
      },
    );
    res.status(201).json(created);
  });

  // ---------------------------------------------------------------------------
  // Responsibility Coordination Overview, Standards, Permissions & Databases
  // ---------------------------------------------------------------------------

  async function resolveResponsibilityCompanyId(id: string): Promise<string> {
    const [row] = await db
      .select({ companyId: responsibilities.companyId })
      .from(responsibilities)
      .where(eq(responsibilities.id, id))
      .limit(1);
    if (!row) throw notFound("Responsibility not found");
    return row.companyId;
  }

  router.get("/responsibilities/:id/coordination", async (req, res) => {
    assertAuthenticated(req);
    const id = req.params.id as string;
    const companyId = await resolveResponsibilityCompanyId(id);
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const overview = await getResponsibilityCoordinationOverview(db, id, actor);
    res.json(overview);
  });

  router.put("/responsibilities/:id/standards", async (req, res) => {
    assertAuthenticated(req);
    const id = req.params.id as string;
    const companyId = await resolveResponsibilityCompanyId(id);
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = putResponsibilityStandardsSchema.parse(req.body);
    const directedPerson =
      req.actor.type === "agent" ? await agentPersonInCompany(db, req, companyId) : null;
    const authorizingUserId =
      req.actor.type === "agent" ? (req.actor.authorizingUserId ?? null) : null;
    const result = await putResponsibilityStandards(db, id, body.markdown, actor, {
      directedByUserId:
        directedPerson && (!authorizingUserId || authorizingUserId === directedPerson.userId)
          ? directedPerson.userId
          : null,
    });
    await logCoordActivity(
      req,
      companyId,
      "responsibility.standards_updated",
      "responsibility",
      id,
      {
        standardsDocumentId: result.standardsDocumentId,
        revisionNumber: result.revisionNumber,
      },
    );
    res.json(result);
  });

  router.put("/responsibilities/:id/permissions", async (req, res) => {
    assertAuthenticated(req);
    const id = req.params.id as string;
    const companyId = await resolveResponsibilityCompanyId(id);
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const body = putResponsibilityPermissionsSchema.parse(req.body);
    const result = await putResponsibilityPermissions(db, id, body, actor);
    await logCoordActivity(
      req,
      companyId,
      "responsibility.permissions_updated",
      "responsibility",
      id,
      {
        accessMode: result.accessMode,
        grantCount: result.permissions.length,
      },
    );
    res.json(result);
  });

  async function handleAttachResponsibilityDatabase(req: Request, res: Response) {
    assertAuthenticated(req);
    const id = req.params.id as string;
    const companyId = await resolveResponsibilityCompanyId(id);
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const result = await attachDatabaseToResponsibility(
      db,
      id,
      req.params.databaseId as string,
      actor,
    );
    if (result.created) {
      await logCoordActivity(
        req,
        companyId,
        "responsibility.database_linked",
        "responsibility",
        id,
        { databaseId: result.databaseId },
      );
    }
    res.status(result.created ? 201 : 200).json(result);
  }

  router.put("/responsibilities/:id/databases/:databaseId", handleAttachResponsibilityDatabase);
  router.post("/responsibilities/:id/databases/:databaseId", handleAttachResponsibilityDatabase);

  router.delete("/responsibilities/:id/databases/:databaseId", async (req, res) => {
    assertAuthenticated(req);
    const id = req.params.id as string;
    const companyId = await resolveResponsibilityCompanyId(id);
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const directedPerson =
      req.actor.type === "agent" ? await agentPersonInCompany(db, req, companyId) : null;
    const authorizingUserId =
      req.actor.type === "agent" ? (req.actor.authorizingUserId ?? null) : null;
    const removed = await detachDatabaseFromResponsibility(
      db,
      id,
      req.params.databaseId as string,
      actor,
      {
        directedByUserId:
          directedPerson && (!authorizingUserId || authorizingUserId === directedPerson.userId)
            ? directedPerson.userId
            : null,
      },
    );
    if (removed) {
      await logCoordActivity(
        req,
        companyId,
        "responsibility.database_unlinked",
        "responsibility",
        id,
        { databaseId: req.params.databaseId as string },
      );
    }
    res.json({ removed });
  });

  // ---------------------------------------------------------------------------
  // Routine Record & Review Event Triggers
  // ---------------------------------------------------------------------------

  async function resolveRoutineForEventTriggers(routineId: string) {
    const [row] = await db
      .select({
        companyId: routines.companyId,
        assigneeAgentId: routines.assigneeAgentId,
        projectId: routines.projectId,
      })
      .from(routines)
      .where(eq(routines.id, routineId))
      .limit(1);
    if (!row) throw notFound("Routine not found");
    return row;
  }

  router.get("/routines/:routineId/event-triggers", async (req, res) => {
    assertAuthenticated(req);
    const routineId = req.params.routineId as string;
    const routine = await resolveRoutineForEventTriggers(routineId);
    if (!hasCompanyAccess(req, routine.companyId)) {
      throw notFound("Routine not found");
    }
    assertCompanyAccess(req, routine.companyId);
    if (!(await isRoutineReadableByRequest(db, req, routine))) {
      throw notFound("Routine not found");
    }
    const actor = await resolveRecordServiceActor(db, req, routine.companyId);
    const map = await listRoutineEventTriggersForRoutinesInTx(db, routine.companyId, [routineId], actor);
    const list = map.get(routineId) ?? [];
    res.json({ eventTriggers: list, triggers: list });
  });

  router.post("/routines/:routineId/event-triggers", async (req, res) => {
    assertAuthenticated(req);
    const routineId = req.params.routineId as string;
    const routine = await assertCanManageExistingRoutine(req, routineId);
    await assertBoardCanAssignTasks(req, routine.companyId);
    await assertAgentCanAssign(req, routine, routine.assigneeAgentId === req.actor.agentId);
    const actor = await resolveRecordServiceActor(db, req, routine.companyId);
    const body = upsertRoutineEventTriggerSchema.parse(req.body);
    const trigger = await upsertRoutineEventTrigger(db, routineId, body, actor);
    await logCoordActivity(
      req,
      routine.companyId,
      "routine.event_trigger_upserted",
      "routine",
      routineId,
      {
        triggerId: trigger.id,
        kind: trigger.kind,
        watchDatabaseId: trigger.watchDatabaseId,
      },
    );
    res.status(201).json({ eventTrigger: trigger, trigger });
  });

  router.delete("/routines/:routineId/event-triggers/:triggerId", async (req, res) => {
    assertAuthenticated(req);
    const routineId = req.params.routineId as string;
    const routine = await assertCanManageExistingRoutine(req, routineId);
    await assertBoardCanAssignTasks(req, routine.companyId);
    await assertAgentCanAssign(req, routine, routine.assigneeAgentId === req.actor.agentId);
    await resolveRecordServiceActor(db, req, routine.companyId);
    const deleted = await deleteRoutineEventTrigger(
      db,
      routine.companyId,
      routineId,
      req.params.triggerId as string,
    );
    if (!deleted) throw notFound("Routine event trigger not found");
    await logCoordActivity(
      req,
      routine.companyId,
      "routine.event_trigger_deleted",
      "routine",
      routineId,
      { triggerId: req.params.triggerId as string },
    );
    res.json({ deleted: true });
  });

  return router;
}
