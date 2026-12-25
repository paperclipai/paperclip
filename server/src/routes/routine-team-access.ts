import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import type { RoutineVisibilityActor } from "../services/routines.js";
import { resolveActorResponsibleUserIds } from "../services/authorization-read-scope.js";
import { agentPersonInCompany } from "./agent-person-authz.js";

/**
 * Resolves the routine visibility actor for a request, preserving both the
 * agent identity and any responsible/authorizing user identity so an agent
 * acting for a person outside a team cannot bypass routine or private-project
 * team boundaries.
 */
export async function resolveRoutineVisibilityActor(
  db: Db,
  req: Request,
  companyId?: string,
): Promise<RoutineVisibilityActor> {
  if (req.actor.type === "board" && req.actor.userId) {
    return { subjectType: "user", subjectId: req.actor.userId };
  }
  if (req.actor.type === "agent" && req.actor.agentId) {
    const responsibleUserIds = new Set(resolveActorResponsibleUserIds(req.actor));
    const effectiveCompanyId = companyId ?? req.actor.companyId ?? null;
    if (effectiveCompanyId) {
      const person = await agentPersonInCompany(db, req, effectiveCompanyId);
      if (person?.userId) responsibleUserIds.add(person.userId);
    }
    return {
      subjectType: "agent",
      subjectId: req.actor.agentId,
      responsibleUserIds: [...responsibleUserIds],
    };
  }
  return null;
}

export async function canRequestAccessRoutine<TRoutine extends { companyId: string }>(
  db: Db,
  svc: {
    canActorAccessRoutine?: (routine: TRoutine, actor: RoutineVisibilityActor) => Promise<boolean>;
  },
  req: Request,
  routine: TRoutine,
): Promise<boolean> {
  if (typeof svc.canActorAccessRoutine !== "function") return true;
  const actor = await resolveRoutineVisibilityActor(db, req, routine.companyId);
  return svc.canActorAccessRoutine(routine, actor);
}

export async function isRequestRoutineOwnerTeamMember(
  db: Db,
  svc: {
    isActorInTeam?: (
      companyId: string,
      teamId: string,
      actor: RoutineVisibilityActor,
    ) => Promise<boolean>;
  },
  req: Request,
  companyId: string,
  ownerTeamId: string | null | undefined,
): Promise<boolean> {
  if (!ownerTeamId || typeof svc.isActorInTeam !== "function") return false;
  const actor = await resolveRoutineVisibilityActor(db, req, companyId);
  return svc.isActorInTeam(companyId, ownerTeamId, actor);
}
