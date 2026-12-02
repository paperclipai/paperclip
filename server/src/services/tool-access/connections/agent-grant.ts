import { and, desc, eq, exists, inArray, ne, or, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, connectionGrantDelegations, connectionGrants, toolAccessAuditEvents, toolConnections } from "@paperclipai/db";
import type { CreateToolConnection } from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../../../errors.js";
import { connectionActorUserId } from "../actor.js";
import type { ActorInfo } from "../types.js";

type ConnectionGrant = typeof connectionGrants.$inferSelect;

export function agentGrantScope(db: Pick<Db, "select">, agentId: string): SQL {
  return or(
    eq(connectionGrants.subjectAgentId, agentId),
    exists(db.select({ id: connectionGrantDelegations.id }).from(connectionGrantDelegations).where(and(
      eq(connectionGrantDelegations.companyId, connectionGrants.companyId),
      eq(connectionGrantDelegations.grantId, connectionGrants.id),
      eq(connectionGrantDelegations.agentId, agentId),
    ))),
  )!;
}

export function agentGrantPreference(agentId: string): SQL[] {
  return [desc(eq(connectionGrants.status, "active")), desc(eq(connectionGrants.subjectAgentId, agentId))];
}

export async function sharedAgentGrantIds(
  db: Pick<Db, "select">,
  companyId: string,
  agentId: string,
  connectionIds: string[],
): Promise<Map<string, string>> {
  if (connectionIds.length === 0) return new Map();
  const rows = await db.select({ grantId: connectionGrantDelegations.grantId, connectionId: connectionGrants.connectionId })
    .from(connectionGrantDelegations)
    .innerJoin(connectionGrants, and(
      eq(connectionGrants.companyId, connectionGrantDelegations.companyId),
      eq(connectionGrants.id, connectionGrantDelegations.grantId),
    ))
    .where(and(
      eq(connectionGrantDelegations.companyId, companyId),
      eq(connectionGrantDelegations.agentId, agentId),
      eq(connectionGrants.kind, "agent"),
      inArray(connectionGrants.connectionId, connectionIds),
    ));
  return new Map(rows.map((row) => [row.grantId, row.connectionId]));
}

export async function reauthorizeAgentGrant(
  tx: Pick<Db, "select" | "delete">,
  grant: Pick<ConnectionGrant, "id" | "companyId" | "kind">,
  next: { authorizingUserId: string | null; externalId?: string | null },
): Promise<{ createdByUserId?: string }> {
  if (grant.kind !== "agent") return {};
  const [current] = await tx.select({ createdByUserId: connectionGrants.createdByUserId, providerTenant: connectionGrants.providerTenant })
    .from(connectionGrants)
    .where(and(eq(connectionGrants.companyId, grant.companyId), eq(connectionGrants.id, grant.id)))
    .for("update");
  if (!current) return {};
  const previousExternalId = current.providerTenant?.externalId ?? null;
  const accountChanged = Boolean(next.externalId && previousExternalId && next.externalId !== previousExternalId);
  const authorizerChanged = Boolean(next.authorizingUserId && next.authorizingUserId !== current.createdByUserId);
  if (accountChanged || authorizerChanged) {
    await tx.delete(connectionGrantDelegations).where(and(
      eq(connectionGrantDelegations.companyId, grant.companyId),
      eq(connectionGrantDelegations.grantId, grant.id),
    ));
  }
  return next.authorizingUserId ? { createdByUserId: next.authorizingUserId } : {};
}

export function dedicatedIdentityAgentIds(
  connection: { credentialPolicy: string },
  grants: Array<Pick<ConnectionGrant, "kind" | "status" | "subjectAgentId"> & { delegations?: Array<{ agentId: string }> }>,
): string[] {
  if (connection.credentialPolicy !== "per_agent") return [];
  const active = grants.filter((grant) => grant.kind === "agent" && grant.status === "active" && grant.subjectAgentId);
  return [...new Set(active.flatMap((grant) => [grant.subjectAgentId!, ...(grant.delegations ?? []).map((row) => row.agentId)]))];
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
      const authorizer = previous
        ? await reauthorizeAgentGrant(tx, previous, { authorizingUserId: connectionActorUserId(input.actor) })
        : {};
      const [current] = previous
        ? await tx
            .update(connectionGrants)
            .set({
              ...authorizer,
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

  async function replaceSharedAgents(input: {
    companyId: string;
    connectionId: string;
    grantId: string;
    agentIds: string[];
    actorUserId: string;
    actor?: ActorInfo;
    mayShare: (grant: ConnectionGrant) => boolean;
  }): Promise<Array<typeof connectionGrantDelegations.$inferSelect>> {
    return db.transaction(async (tx) => {
      const [grant] = await tx.select().from(connectionGrants).where(and(
        eq(connectionGrants.companyId, input.companyId),
        eq(connectionGrants.connectionId, input.connectionId),
        eq(connectionGrants.id, input.grantId),
        eq(connectionGrants.kind, "agent"),
      )).for("update");
      if (!grant?.subjectAgentId) throw notFound("Dedicated account not found");
      if (!input.mayShare(grant)) {
        throw forbidden("Only the person who connected this account or a company admin can share it with other agents");
      }
      if (grant.status !== "active") {
        throw conflict("Reconnect this dedicated account before you share it", { code: "dedicated_account_inactive" });
      }
      const requested = [...new Set(input.agentIds)].filter((agentId) => agentId !== grant.subjectAgentId);
      const found = requested.length === 0 ? [] : await tx.select({ id: agents.id }).from(agents).where(and(
        eq(agents.companyId, input.companyId),
        inArray(agents.id, requested),
        ne(agents.status, "terminated"),
      )).for("no key update");
      if (found.length !== requested.length) {
        throw unprocessable("Share a dedicated account only with active agents in this company", { code: "dedicated_account_agent_invalid" });
      }
      const existing = await tx.select().from(connectionGrantDelegations).where(and(
        eq(connectionGrantDelegations.companyId, input.companyId),
        eq(connectionGrantDelegations.grantId, grant.id),
      ));
      const removed = existing.filter((row) => !requested.includes(row.agentId)).map((row) => row.id);
      const added = requested.filter((agentId) => !existing.some((row) => row.agentId === agentId));
      if (removed.length > 0) {
        await tx.delete(connectionGrantDelegations).where(and(
          eq(connectionGrantDelegations.companyId, input.companyId),
          inArray(connectionGrantDelegations.id, removed),
        ));
      }
      if (added.length > 0) {
        await tx.insert(connectionGrantDelegations).values(added.map((agentId) => ({
          companyId: input.companyId,
          grantId: grant.id,
          agentId,
          createdByUserId: input.actorUserId,
        })));
      }
      if (added.length > 0 || removed.length > 0) {
        await tx.insert(toolAccessAuditEvents).values({
          companyId: input.companyId,
          connectionId: input.connectionId,
          actorType: input.actor?.actorType ?? "user",
          actorId: input.actor?.actorId ?? input.actorUserId,
          action: "connection_grant.shared_agents_replaced",
          outcome: "success",
          reasonCode: "dedicated_account_shared",
          details: {
            grantId: grant.id,
            subjectAgentId: grant.subjectAgentId,
            addedAgentIds: added,
            removedAgentIds: existing.filter((row) => removed.includes(row.id)).map((row) => row.agentId),
          },
        });
      }
      return tx.select().from(connectionGrantDelegations).where(and(
        eq(connectionGrantDelegations.companyId, input.companyId),
        eq(connectionGrantDelegations.grantId, grant.id),
      ));
    });
  }

  return { upsertConnectAgentGrant, activeAgentGrant, replaceSharedAgents };
}
