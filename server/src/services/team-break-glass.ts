import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, instanceUserRoles, teamMembers, teams } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { logActivity } from "./activity-log.js";
import type { AuthorizationActor } from "./authorization.js";
import { publishLiveEvent } from "./live-events.js";

export type BreakGlassResourceType =
  | "project"
  | "issue"
  | "channel"
  | "record_database"
  | "document"
  | "folder"
  | "environment"
  | "responsibility"
  | "decision_queue"
  | "pipeline"
  | "case"
  | "approval";

export function isBreakGlassRequested(query: Record<string, unknown> | undefined): boolean {
  if (!query) return false;
  const raw = query.breakGlass;
  return raw === "true" || raw === true || raw === "1";
}

export async function isCompanyAdminActor(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
): Promise<boolean> {
  if (actor.type !== "board") return false;
  if (actor.source === "local_implicit") return true;
  if (!actor.ignoreInstanceAdmin && actor.isInstanceAdmin) return true;
  if (!actor.userId) return false;

  if (!actor.ignoreInstanceAdmin && actor.source !== "cloud_tenant") {
    const [instanceAdmin] = await db
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(
        and(
          eq(instanceUserRoles.userId, actor.userId),
          eq(instanceUserRoles.role, "instance_admin"),
        ),
      )
      .limit(1);
    if (instanceAdmin) return true;
  }

  const [membership] = await db
    .select({
      membershipRole: companyMemberships.membershipRole,
    })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, actor.userId),
        eq(companyMemberships.status, "active"),
      ),
    )
    .limit(1);

  return membership?.membershipRole === "owner" || membership?.membershipRole === "admin";
}

/**
 * Performs an audited break-glass read check for a company owner/admin on a
 * team-private resource. Logs `team.break_glass_read` to `activity_log` and
 * publishes a live event notifying team leads.
 *
 * Throws `403 Forbidden` if a non-admin requests break-glass.
 * Returns `true` when break-glass is authorized and audited.
 */
export async function authorizeAndAuditTeamBreakGlass(
  db: Db,
  input: {
    companyId: string;
    teamId: string | null | undefined;
    actor: AuthorizationActor;
    resourceType: BreakGlassResourceType;
    resourceId: string;
  },
): Promise<boolean> {
  if (!(await isCompanyAdminActor(db, input.actor, input.companyId))) {
    throw forbidden("Break-glass access requires company owner or admin role");
  }

  const team = input.teamId
    ? await db
        .select({
          id: teams.id,
          slug: teams.slug,
          name: teams.name,
        })
        .from(teams)
        .where(and(eq(teams.companyId, input.companyId), eq(teams.id, input.teamId)))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const teamLeadUserIds = team
    ? await db
        .select({
          subjectType: teamMembers.subjectType,
          subjectId: teamMembers.subjectId,
        })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, input.companyId),
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.role, "lead"),
          ),
        )
        .then((rows) => rows.filter((row) => row.subjectType === "user").map((row) => row.subjectId))
    : [];

  const actorType = input.actor.type === "agent" ? "agent" : "user";
  const actorId =
    input.actor.type === "agent"
      ? input.actor.agentId ?? "unknown-agent"
      : input.actor.userId ?? "board";

  await logActivity(db, {
    companyId: input.companyId,
    actorType,
    actorId,
    agentId: input.actor.type === "agent" ? input.actor.agentId ?? null : null,
    runId: input.actor.runId ?? null,
    action: "team.break_glass_read",
    entityType: team ? "team" : input.resourceType,
    entityId: team ? team.id : input.resourceId,
    details: {
      teamId: team?.id ?? input.teamId ?? null,
      teamSlug: team?.slug ?? null,
      teamName: team?.name ?? null,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      teamLeadUserIds,
    },
  });

  publishLiveEvent({
    companyId: input.companyId,
    type: "team.break_glass_read",
    payload: {
      teamId: team?.id ?? input.teamId ?? null,
      teamSlug: team?.slug ?? null,
      teamName: team?.name ?? null,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      actorType,
      actorId,
      teamLeadUserIds,
      occurredAt: new Date().toISOString(),
    },
  });

  return true;
}
