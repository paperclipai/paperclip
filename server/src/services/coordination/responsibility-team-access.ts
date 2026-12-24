import type { Db, ResponsibilityPermissionRow } from "@paperclipai/db";
import {
  getActorTeamIds,
  resolveActorResponsibleUserIds,
} from "../authorization-read-scope.js";
import type { DbOrTx, RecordServiceActor } from "../records/common.js";

const SKILL_REF_RE = /(?:^|[\s(`])(?:\/|\$)([a-z0-9][a-z0-9_-]{1,80})\b/gi;

export function extractReferencedSkillSlugs(
  texts: ReadonlyArray<string | null | undefined>,
): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    SKILL_REF_RE.lastIndex = 0;
    let match: RegExpExecArray | null = null;
    while ((match = SKILL_REF_RE.exec(text)) !== null) {
      const slug = match[1]?.toLowerCase();
      if (slug) found.add(slug);
    }
  }
  return [...found];
}

/**
 * Resolves the effective active team IDs for responsibility access checks.
 * When an agent acts on behalf of a responsible user, returns the intersection
 * of the agent's teams and the responsible user's teams so an agent cannot
 * read, edit, or manage a team-scoped responsibility its responsible user does
 * not belong to.
 */
export async function resolveEffectiveResponsibilityTeamIds(
  tx: DbOrTx,
  companyId: string,
  actor?: RecordServiceActor,
): Promise<string[]> {
  if (!actor) return [];
  if (actor.actorType === "user" && actor.userId) {
    if (actor.actorTeamIds) return [...actor.actorTeamIds];
    return getActorTeamIds(tx as unknown as Db, companyId, "user", actor.userId);
  }
  if (actor.actorType === "agent" && actor.agentId) {
    const agentTeams = actor.actorTeamIds
      ? [...actor.actorTeamIds]
      : await getActorTeamIds(tx as unknown as Db, companyId, "agent", actor.agentId);
    if (agentTeams.length === 0) return [];
    const responsibleUserIds = actor.authActor
      ? resolveActorResponsibleUserIds(actor.authActor)
      : [];
    if (responsibleUserIds.length === 0) {
      return agentTeams;
    }
    if (responsibleUserIds.length === 1 && actor.responsibleUserTeamIds) {
      const responsibleSet = new Set(actor.responsibleUserTeamIds);
      return agentTeams.filter((teamId) => responsibleSet.has(teamId));
    }
    let effective = new Set(agentTeams);
    for (const responsibleUserId of responsibleUserIds) {
      const userTeams = await getActorTeamIds(
        tx as unknown as Db,
        companyId,
        "user",
        responsibleUserId,
      );
      const userSet = new Set(userTeams);
      effective = new Set([...effective].filter((teamId) => userSet.has(teamId)));
      if (effective.size === 0) break;
    }
    return [...effective];
  }
  return [];
}

/**
 * Intersects caller-provided team IDs with `actor.responsibleUserTeamIds` when
 * `evaluateResponsibilityEffectivePermissions` is called synchronously with
 * preloaded team lists.
 */
export function intersectResponsibilityActorTeamIds(
  actor: RecordServiceActor,
  actorTeamIds?: readonly string[],
): string[] {
  const baseTeams = actorTeamIds ?? actor.actorTeamIds ?? [];
  if (actor.actorType !== "agent") {
    return [...baseTeams];
  }
  const responsibleUserIds = actor.authActor
    ? resolveActorResponsibleUserIds(actor.authActor)
    : [];
  if (responsibleUserIds.length === 0 || !actor.responsibleUserTeamIds) {
    return [...baseTeams];
  }
  const responsibleSet = new Set(actor.responsibleUserTeamIds);
  return baseTeams.filter((teamId) => responsibleSet.has(teamId));
}

export function evaluateTeamResponsibilityPermissions(params: {
  effectiveTeamIds: readonly string[];
  ownerTeamId?: string | null;
  permissionRows: readonly Pick<
    ResponsibilityPermissionRow,
    "principalType" | "principalId" | "canRead" | "canEdit" | "canManage"
  >[];
  isViewer: boolean;
}): { read: boolean; edit: boolean; manage: boolean } | null {
  const { effectiveTeamIds, ownerTeamId, permissionRows, isViewer } = params;
  if (effectiveTeamIds.length === 0) return null;
  const teamMatches = permissionRows.filter(
    (r) => r.principalType === "team" && effectiveTeamIds.includes(r.principalId),
  );
  if (teamMatches.length > 0) {
    return {
      read: teamMatches.some((r) => r.canRead),
      edit: isViewer ? false : teamMatches.some((r) => r.canEdit),
      manage: isViewer ? false : teamMatches.some((r) => r.canManage),
    };
  }
  if (ownerTeamId && effectiveTeamIds.includes(ownerTeamId)) {
    return {
      read: true,
      edit: !isViewer,
      manage: !isViewer,
    };
  }
  return null;
}
