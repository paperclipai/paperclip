import { and, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  connectionGrants,
  toolAccessAuditEvents,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfiles,
} from "@paperclipai/db";
import type { CreateToolConnection } from "@paperclipai/shared";
import { conflict } from "../../../errors.js";
import { connectionActorUserId } from "../actor.js";
import type { ActorInfo } from "../types.js";

type ConnectionGrant = typeof connectionGrants.$inferSelect;

const APP_PROFILE_PREFIX = "app:";

export async function agentPickedConnectionIds(
  db: Pick<Db, "select">,
  companyId: string,
  agentId: string,
  connectionIds: string[],
): Promise<Set<string>> {
  if (connectionIds.length === 0) return new Set();
  const [installs, bindings] = await Promise.all([
    db.select({ connectionId: toolConnectionInstalls.connectionId }).from(toolConnectionInstalls).where(and(
      eq(toolConnectionInstalls.companyId, companyId),
      inArray(toolConnectionInstalls.connectionId, connectionIds),
      eq(toolConnectionInstalls.targetType, "agent"),
      eq(toolConnectionInstalls.targetId, agentId),
    )),
    db.select({ profileKey: toolProfiles.profileKey }).from(toolProfileBindings)
      .innerJoin(toolProfiles, eq(toolProfiles.id, toolProfileBindings.profileId))
      .where(and(
        eq(toolProfileBindings.companyId, companyId),
        eq(toolProfiles.companyId, companyId),
        eq(toolProfiles.status, "active"),
        inArray(toolProfiles.profileKey, connectionIds.map((id) => `${APP_PROFILE_PREFIX}${id}`)),
        eq(toolProfileBindings.targetType, "agent"),
        eq(toolProfileBindings.targetId, agentId),
      )),
  ]);
  return new Set([
    ...installs.map((row) => row.connectionId),
    ...bindings.map((row) => row.profileKey.slice(APP_PROFILE_PREFIX.length)),
  ]);
}

export async function dedicatedIdentityAgentIds(
  db: Pick<Db, "select">,
  connection: { id: string; companyId: string; credentialPolicy: string },
  grants: Array<Pick<ConnectionGrant, "kind" | "status" | "subjectAgentId">>,
): Promise<string[]> {
  if (connection.credentialPolicy !== "per_agent") return [];
  const signedIn = grants.filter((grant) => grant.kind === "agent" && grant.status === "active" && grant.subjectAgentId)
    .map((grant) => grant.subjectAgentId!);
  if (signedIn.length === 0) return [];
  const [installs, bindings] = await Promise.all([
    db.select({ agentId: toolConnectionInstalls.targetId }).from(toolConnectionInstalls).where(and(
      eq(toolConnectionInstalls.companyId, connection.companyId),
      eq(toolConnectionInstalls.connectionId, connection.id),
      eq(toolConnectionInstalls.targetType, "agent"),
    )),
    db.select({ agentId: toolProfileBindings.targetId }).from(toolProfileBindings)
      .innerJoin(toolProfiles, eq(toolProfiles.id, toolProfileBindings.profileId))
      .where(and(
        eq(toolProfileBindings.companyId, connection.companyId),
        eq(toolProfiles.companyId, connection.companyId),
        eq(toolProfiles.status, "active"),
        eq(toolProfiles.profileKey, `${APP_PROFILE_PREFIX}${connection.id}`),
        eq(toolProfileBindings.targetType, "agent"),
      )),
  ]);
  return [...new Set([...signedIn, ...installs.map((row) => row.agentId), ...bindings.map((row) => row.agentId)])];
}

export async function agentGrantScope(
  db: Pick<Db, "select">,
  connection: { id: string; companyId: string },
  agentId: string,
): Promise<SQL | undefined> {
  const picked = await agentPickedConnectionIds(db, connection.companyId, agentId, [connection.id]);
  return picked.has(connection.id) ? undefined : eq(connectionGrants.subjectAgentId, agentId);
}

export function agentGrantPreference(agentId: string): SQL[] {
  return [desc(eq(connectionGrants.status, "active")), desc(eq(connectionGrants.subjectAgentId, agentId))];
}

/**
 * Dedicated-agent identities. A per-agent connection signs in exactly one
 * agent: its credential lives on that agent's grant, never on the connection.
 * OAuth methods write the grant in their callback; methods without sign-in
 * write it here when connect names the agent.
 */
export function createAgentGrantStore(db: Db) {
  /** Upsert the one active agent grant; a grant for another agent is a conflict. */
  async function upsertConnectAgentGrant(input: {
    companyId: string;
    connectionId: string;
    subjectAgentId: string;
    credentialSecretRefs: CreateToolConnection["credentialSecretRefs"];
    actor?: ActorInfo;
  }): Promise<{ previous: ConnectionGrant | null; current: ConnectionGrant }> {
    return db.transaction(async (tx) => {
      // Lock the connection first: with no grant rows yet, locking grants
      // alone would let two concurrent connects each add a different agent.
      await tx
        .select({ id: toolConnections.id })
        .from(toolConnections)
        .where(and(eq(toolConnections.id, input.connectionId), eq(toolConnections.companyId, input.companyId)))
        .for("update");
      const grants = await tx
        .select()
        .from(connectionGrants)
        .where(and(
          eq(connectionGrants.companyId, input.companyId),
          eq(connectionGrants.connectionId, input.connectionId),
          eq(connectionGrants.kind, "agent"),
        ))
        .for("update");
      if (grants.some((grant) => grant.status === "active" && grant.subjectAgentId !== input.subjectAgentId)) {
        throw conflict(
          "This connection already belongs to another agent. Add a separate connection for this agent.",
          { code: "connection_agent_identity_in_use" },
        );
      }
      const previous = grants.find((grant) => grant.subjectAgentId === input.subjectAgentId) ?? null;
      const [current] = previous
        ? await tx
            .update(connectionGrants)
            .set({
              credentialSecretRefs: input.credentialSecretRefs,
              status: "active",
              revokedAt: null,
              revokedByAgentId: null,
              revokedByUserId: null,
              updatedAt: new Date(),
            })
            .where(eq(connectionGrants.id, previous.id))
            .returning()
        : await tx
            .insert(connectionGrants)
            .values({
              companyId: input.companyId,
              connectionId: input.connectionId,
              kind: "agent",
              subjectAgentId: input.subjectAgentId,
              credentialSecretRefs: input.credentialSecretRefs,
              status: "active",
              isDefault: false,
              createdByAgentId: input.actor?.actorType === "agent" ? (input.actor.actorId ?? null) : null,
              createdByUserId: connectionActorUserId(input.actor),
            })
            .returning();
      if (!current) throw new Error("Failed to save the agent connection grant");
      await tx.insert(toolAccessAuditEvents).values({
        companyId: input.companyId,
        connectionId: input.connectionId,
        actorType: input.actor?.actorType ?? "system",
        actorId: input.actor?.actorId ?? null,
        action: previous ? "connection_grant.updated" : "connection_grant.created",
        outcome: "success",
        reasonCode: previous ? "agent_identity_reconnected" : "agent_identity_created",
        details: {
          kind: "agent",
          subjectAgentId: input.subjectAgentId,
          credentialSecretRefCount: input.credentialSecretRefs.length,
        },
      });
      return { previous, current };
    });
  }

  /** The connection's single active agent grant, or null when there is none or more than one. */
  async function activeAgentGrant(companyId: string, connectionId: string): Promise<ConnectionGrant | null> {
    const grants = await db
      .select()
      .from(connectionGrants)
      .where(and(
        eq(connectionGrants.companyId, companyId),
        eq(connectionGrants.connectionId, connectionId),
        eq(connectionGrants.kind, "agent"),
        eq(connectionGrants.status, "active"),
      ))
      .limit(2);
    return grants.length === 1 ? grants[0]! : null;
  }

  return { upsertConnectAgentGrant, activeAgentGrant };
}
