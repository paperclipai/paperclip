import { activityLog, agents, companies, grokBotRoutines, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { logActivity, publishActivity, type ActivityPublication } from "../../services/activity-log.js";
import { CROSS_ISSUE_INFLUENCE_LIMIT } from "../../services/cross-issue-influence-limit.js";
import { budgetService, budgetServiceInTransaction } from "../../services/budgets.js";
import { logger } from "../../middleware/logger.js";
import { notifyQueuedRunDispatch } from "../../services/run-dispatch-notifications.js";
import { authorizeExternalBotBinding } from "../../services/external-bot-authority.js";
import { grokRoutineService } from "../../services/grok-bot/routine.js";
import { timeGrokPhase } from "../../services/public-mcp/agent-mcp-timing.js";
import { McpApiError, McpCapabilityError, object, type ApiDispatch } from "../../services/public-mcp/contracts.js";
import { executeMcpMutation } from "../../services/public-mcp/mutation-receipts.js";
import { McpOAuthError, type McpPrincipal } from "../../services/public-mcp/oauth.js";
import { externalOverlapSubqueriesSql, extractSingleSqlRow, withExternalAdmissionGuard } from "./admission.js";
import { grokDirectReads, readTaskCore } from "./grok-direct-reads.js";
import { grokDirectWrites } from "./grok-direct-writes.js";

async function authorizeConnection(db: Db, principal: McpPrincipal) {
  const binding = await authorizeExternalBotBinding(db, principal, { provider: "grok_bot" });
  const { companyId, agentId, operatorId } = binding;
  const { grant, actor } = principal;
  if (actor.type !== "agent" || actor.agentId !== agentId || actor.companyId !== companyId ||
      actor.source !== "mcp_oauth" || actor.runId || grant.agentId !== agentId ||
      grant.userId !== operatorId || principal.company.id !== companyId) {
    throw new McpCapabilityError("Use the paired Grok Bot agent connection.");
  }
  return binding;
}

type Connection = Awaited<ReturnType<typeof authorizeConnection>>;

type ConcurrentReadCheck = (principal: McpPrincipal, bindingId: string, operation: string) => Promise<boolean>;

async function assertAvailable(db: Db, principal: McpPrincipal, binding: Connection, canRead?: () => Promise<boolean>) {
  const { companyId, agentId } = binding;
  const { grant } = principal;
  const [state, recovery] = await Promise.all([
    db.execute(sql`select ${externalOverlapSubqueriesSql(companyId, agentId, "direct")}, exists (
      select 1 from ${grokBotRoutines}
      join ${companies} on ${companies.id} = ${grokBotRoutines.companyId}
      join ${agents} on ${agents.companyId} = ${companies.id} and ${agents.id} = ${grokBotRoutines.agentId}
      where ${grokBotRoutines.companyId} = ${companyId} and ${companies.status} = 'active'
        and ${grokBotRoutines.agentId} = ${agentId} and ${agents.lifecycleState} = 'ready'
        and ${grokBotRoutines.bindingId} = ${binding.id}
        and ${grokBotRoutines.bindingGeneration} = ${binding.generation}
        and ${grokBotRoutines.verifiedAt} is not null and ${grokBotRoutines.verifiedGrantId} = ${grant.id}
    ) as verified`),
    grokRoutineService(db).recoveryNeeded(companyId, agentId),
  ]);
  const overlap = extractSingleSqlRow<{
    verified: boolean; hasHold: boolean; hasMuse: boolean; dotBindingId: string | null; hasClaimed: boolean;
  }>(state, "grokDirect");
  if (!overlap.verified || recovery || overlap.hasHold) {
    throw new McpCapabilityError("Check Grok Bot readiness and recovery in Paperclip before retrying.");
  }
  if (overlap.hasMuse || overlap.dotBindingId || overlap.hasClaimed) {
    if (!overlap.hasMuse && overlap.hasClaimed && overlap.dotBindingId === binding.id && await canRead?.()) return;
    throw new McpCapabilityError("A managed assignment is active. Use its authorized tools or wait for it to finish.");
  }
}

async function admitWrite(
  db: Db, principal: McpPrincipal, binding: Connection,
  operation: string, requestId: unknown,
) {
  const { companyId, agentId } = binding;
  const publications: ActivityPublication[] = [];
  await db.transaction(tx => withExternalAdmissionGuard(tx, companyId, agentId, async () => {
    const query = tx as unknown as Db;
    try {
      const current = await authorizeConnection(query, principal);
      if (current.id !== binding.id || current.generation !== binding.generation) throw new McpApiError(403);
      await assertAvailable(query, principal, current);
    } catch (error) {
      if (error instanceof McpCapabilityError || error instanceof McpOAuthError) throw new McpApiError(403);
      throw error;
    }
    const recent = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.agentId, agentId),
      eq(activityLog.action, "mcp.tool_called"), gt(activityLog.createdAt, sql`statement_timestamp() - interval '1 minute'`),
    )).limit(CROSS_ISSUE_INFLUENCE_LIMIT);
    if (recent.length >= CROSS_ISSUE_INFLUENCE_LIMIT) throw new McpApiError(429, { code: "MCP_DIRECT_WRITE_LIMIT" });
    await logActivity(tx, {
      companyId, agentId, actorType: "agent", actorId: agentId, responsibleUserIdOverride: binding.operatorId,
      action: "mcp.tool_called", entityType: "mcp_connection", entityId: principal.grant.id,
      details: { clientId: principal.grant.clientId, operation, requestId },
    }, publications);
  }));
  publications.forEach(publishActivity);
}

async function resumeQueuedWork(db: Db, { companyId, agentId }: Connection) {
  await db.transaction(async tx => {
    const [queued] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued"),
    )).limit(1);
    if (queued) await notifyQueuedRunDispatch(tx, { companyId, agentId });
  }).catch(err => logger.warn({ err, companyId, agentId }, "Failed to signal queued work after direct task change"));
}

export function grokDirectTools(db: Db, api: ApiDispatch, origin: () => string, permitsConcurrentRead: ConcurrentReadCheck) {
  return [...grokDirectReads, ...grokDirectWrites].map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
    annotations: {
      readOnlyHint: !tool.write, destructiveHint: !!tool.destructive, idempotentHint: true, openWorldHint: !!tool.write,
    },
    async call(principal: McpPrincipal, raw: unknown): Promise<Record<string, unknown>> {
      const args: Record<string, unknown> = { ...tool.schema.parse(raw), companyId: principal.grant.companyId };
      const binding = await timeGrokPhase("connection", () => authorizeConnection(db, principal));
      const { agentId, companyId, operatorId } = binding;
      const bound: McpPrincipal = {
        ...principal, actor: { type: "agent", source: "mcp_oauth", agentId, companyId, authorizingUserId: operatorId },
      };
      const admitNew = (query: Db) => timeGrokPhase("admission", async () => {
        await assertAvailable(query, bound, binding, tool.write ? undefined :
          () => permitsConcurrentRead(bound, binding.id, tool.name.slice("paperclip_grok_".length)));
        const budgets = tool.write ? budgetServiceInTransaction(query) : budgetService(query);
        if (await budgets.getInvocationBlock(companyId, agentId)) {
          throw new McpCapabilityError("Check the agent's budget in Paperclip before retrying.");
        }
      });
      if (!tool.write) await admitNew(db);
      await timeGrokPhase("contact", async () => {
        await db.update(grokBotRoutines).set({ lastContactAt: sql`statement_timestamp()` }).where(and(
          eq(grokBotRoutines.companyId, companyId), eq(grokBotRoutines.bindingId, binding.id),
          eq(grokBotRoutines.bindingGeneration, binding.generation),
          sql`(${grokBotRoutines.lastContactAt} IS NULL OR ${grokBotRoutines.lastContactAt} < statement_timestamp() - interval '1 second')`,
        ));
      });
      let reserved = false;
      const write = async (receiptId: string) => {
        reserved = true;
        await timeGrokPhase("admission", () => admitWrite(db, bound, binding, tool.name, args.requestId));
        const actor = { ...bound.actor, mcpMutationReceiptId: receiptId };
        return timeGrokPhase("dispatch", () => tool.run({ ...bound, actor }, args, api, origin()));
      };
      const result = tool.write
        ? await executeMcpMutation(db, bound, tool.name, args, write, async saved => {
          const id = z.uuid().parse(object(saved.task).id ?? object(saved.comment).issueId);
          await readTaskCore(bound, id, api);
        }, admitNew).finally(() => reserved ? resumeQueuedWork(db, binding) : undefined)
        : await timeGrokPhase("dispatch", () => tool.run(bound, args, api, origin()));
      if (result.outcome === "unknown" || result.outcome === "rejected") return result;
      const current = await timeGrokPhase("recheck", () => authorizeExternalBotBinding(db, bound, { provider: "grok_bot" }));
      if (current.id !== binding.id || current.generation !== binding.generation || current.operatorId !== operatorId) {
        throw new McpCapabilityError("Grok Bot connection changed. Check the action in Paperclip before retrying.");
      }
      return { outcome: "completed", result };
    },
  }));
}
