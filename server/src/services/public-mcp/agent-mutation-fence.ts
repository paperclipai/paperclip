import { mcpMutationReceipts as receipts, mcpOauthGrants as grants, type Db } from "@paperclipai/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Request } from "express";
import { forbidden } from "../../errors.js";

const fresh = sql`${receipts.createdAt} > statement_timestamp() - interval '5 minutes'`;

function reservedForAgent(companyId: string, agentId: string) {
  return and(
    eq(receipts.companyId, companyId), eq(receipts.status, "reserved"),
    eq(grants.companyId, companyId), eq(grants.purpose, "agent"), eq(grants.agentId, agentId),
    eq(grants.userId, receipts.userId), eq(grants.id, receipts.grantId),
  );
}

export function agentMutationInFlightSql(companyId: string, agentId: string) {
  return sql`exists (
    select 1 from ${receipts}, ${grants}
    where ${reservedForAgent(companyId, agentId)}
      and (${fresh} or not exists (
        select 1 from ${receipts} as candidate
        where candidate.company_id = ${companyId} and candidate.id = ${receipts.id}
        for update skip locked
      ))
  )`;
}

export async function lockAgentMcpMutation(
  tx: Pick<Db, "select">, companyId: string, actor: Request["actor"], action: "create_task" | "update_task" | "comment_task",
) {
  if (actor.type !== "agent" || actor.source !== "mcp_oauth") return;
  if (!actor.mcpMutationReceiptId || !actor.agentId || !actor.authorizingUserId || actor.companyId !== companyId) {
    throw forbidden("Missing agent task change reservation.");
  }
  const [receipt] = await tx.select({ id: receipts.id }).from(receipts)
    .innerJoin(grants, eq(grants.id, receipts.grantId))
    .where(and(
      eq(receipts.id, actor.mcpMutationReceiptId), reservedForAgent(companyId, actor.agentId),
      eq(receipts.operation, `paperclip_grok_${action}:${actor.agentId}`),
      eq(receipts.userId, actor.authorizingUserId), isNull(grants.revokedAt),
    )).for("update", { of: receipts, skipLocked: true });
  if (!receipt) throw forbidden("The task change reservation is no longer active.");
  const [current] = await tx.select({ id: receipts.id }).from(receipts)
    .where(and(eq(receipts.id, receipt.id), eq(receipts.companyId, companyId), fresh));
  if (!current) throw forbidden("The task change reservation expired.");
}
