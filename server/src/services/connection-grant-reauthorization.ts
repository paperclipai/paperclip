import { and, eq, ne, type SQL } from "drizzle-orm";
import { connectionGrants, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type ConnectionGrantReauthorizationDb = Db | DbTransaction;

export interface MarkGrantNeedsReauthorizationInput {
  companyId: string;
  grantId: string;
  reason: string;
  updatedAt?: Date;
  additionalWhere?: SQL | undefined;
  set?: Partial<Pick<typeof connectionGrants.$inferInsert, "credentialSecretRefs" | "isDefault">> & {
    providerTenant?: typeof connectionGrants.$inferInsert["providerTenant"] | SQL;
  };
  actorType?: "agent" | "user" | "system" | "plugin";
  actorId?: string | null;
  agentId?: string | null;
  runId?: string | null;
  issueId?: string | null;
  inTransaction?: boolean;
}

export async function markGrantNeedsReauthorization(
  db: ConnectionGrantReauthorizationDb,
  input: MarkGrantNeedsReauthorizationInput,
): Promise<typeof connectionGrants.$inferSelect | null> {
  const [updated] = await (db as Db)
    .update(connectionGrants)
    .set({
      ...(input.set as Record<string, unknown> | undefined),
      status: "needs_reauthorization",
      updatedAt: input.updatedAt ?? new Date(),
    })
    .where(
      and(
        eq(connectionGrants.id, input.grantId),
        eq(connectionGrants.companyId, input.companyId),
        ne(connectionGrants.status, "needs_reauthorization"),
        input.additionalWhere,
      ),
    )
    .returning();

  if (!updated) return null;

  logger.warn(
    {
      companyId: updated.companyId,
      connectionId: updated.connectionId,
      grantId: updated.id,
      grantKind: updated.kind,
      subjectAgentId: updated.subjectAgentId,
      subjectUserId: updated.subjectUserId,
      reason: input.reason,
    },
    "connection grant marked needs_reauthorization",
  );

  const recordActivity = () =>
    logActivity(db as Db, {
      companyId: updated.companyId,
      actorType: input.actorType ?? "system",
      actorId: input.actorId ?? "system",
      action: "connection_grant.needs_reauthorization",
      entityType: "tool_connection",
      entityId: updated.connectionId,
      agentId: input.agentId ?? updated.subjectAgentId ?? null,
      runId: input.runId ?? null,
      issueId: input.issueId ?? null,
      details: {
        grantId: updated.id,
        grantKind: updated.kind,
        subjectAgentId: updated.subjectAgentId,
        subjectUserId: updated.subjectUserId,
        reason: input.reason,
      },
    });

  if (input.inTransaction) {
    await recordActivity();
  } else {
    try {
      await recordActivity();
    } catch (err) {
      logger.warn(
        {
          err,
          companyId: updated.companyId,
          connectionId: updated.connectionId,
          grantId: updated.id,
          reason: input.reason,
        },
        "failed to log connection_grant.needs_reauthorization activity",
      );
    }
  }

  return updated;
}
