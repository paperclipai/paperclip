import { and, eq } from "drizzle-orm";
import { agents, authUsers, companyMemberships, type Db } from "@paperclipai/db";
import { inTextArray, inUuidArray, isCanonicalUuid } from "../../database-id-filter.js";

export interface PrincipalLabelMaps {
  users: Map<string, string>;
  agents: Map<string, string>;
}

/**
 * Resolves human-readable display labels for company-scoped users and agents.
 *
 * - Users are restricted to active members of `companyId` via `companyMemberships`
 *   and queried with a constant-bind `text[]` array lookup.
 * - Agent IDs are validated with `isCanonicalUuid` before querying `agents.id`
 *   with a constant-bind `uuid[]` array lookup so raw non-UUID property strings
 *   cannot trigger PostgreSQL cast errors.
 */
export async function resolveCompanyPrincipalLabels(
  db: Db,
  companyId: string,
  params: {
    userIds?: Iterable<string>;
    agentIds?: Iterable<string>;
  },
): Promise<PrincipalLabelMaps> {
  const uniqueUserIds: string[] = [];
  const seenUsers = new Set<string>();
  if (params.userIds) {
    for (const raw of params.userIds) {
      if (typeof raw === "string" && raw.length > 0 && !seenUsers.has(raw)) {
        seenUsers.add(raw);
        uniqueUserIds.push(raw);
      }
    }
  }

  const validAgentIds: string[] = [];
  const seenAgents = new Set<string>();
  if (params.agentIds) {
    for (const raw of params.agentIds) {
      if (typeof raw === "string" && isCanonicalUuid(raw) && !seenAgents.has(raw)) {
        seenAgents.add(raw);
        validAgentIds.push(raw);
      }
    }
  }

  const [userRows, agentRows] = await Promise.all([
    uniqueUserIds.length > 0
      ? db
          .select({
            id: authUsers.id,
            name: authUsers.name,
            email: authUsers.email,
          })
          .from(authUsers)
          .innerJoin(
            companyMemberships,
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, authUsers.id),
              eq(companyMemberships.status, "active"),
            ),
          )
          .where(inTextArray(authUsers.id, uniqueUserIds))
      : Promise.resolve([]),
    validAgentIds.length > 0
      ? db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, validAgentIds)))
      : Promise.resolve([]),
  ]);

  const usersMap = new Map<string, string>();
  for (const u of userRows) {
    usersMap.set(u.id, (u.name && u.name.trim()) || u.email || u.id);
  }

  const agentsMap = new Map<string, string>();
  for (const a of agentRows) {
    agentsMap.set(a.id, (a.name && a.name.trim()) || a.id);
  }

  return { users: usersMap, agents: agentsMap };
}
