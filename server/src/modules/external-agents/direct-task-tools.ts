import { activityLog, heartbeatRuns, type Db, type dotAgentBindings } from "@paperclipai/db";
import { and, eq, gt, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { logActivity, publishActivity, type ActivityPublication } from "../../services/activity-log.js";
import { CROSS_ISSUE_INFLUENCE_LIMIT } from "../../services/cross-issue-influence-limit.js";
import { budgetService, budgetServiceInTransaction } from "../../services/budgets.js";
import { logger } from "../../middleware/logger.js";
import { notifyQueuedRunDispatch } from "../../services/run-dispatch-notifications.js";
import { authorizeExternalBotBinding } from "../../services/external-bot-authority.js";
import { McpApiError, McpCapabilityError, object, type ApiDispatch } from "../../services/public-mcp/contracts.js";
import { executeMcpMutation } from "../../services/public-mcp/mutation-receipts.js";
import { McpOAuthError, type McpPrincipal } from "../../services/public-mcp/oauth.js";
import { externalOverlapSubqueriesSql, extractSingleSqlRow, withExternalAdmissionGuard } from "./admission.js";
import { directTaskReads, readTaskCore } from "./direct-task-reads.js";
import { directTaskWrites } from "./direct-task-writes.js";

type Connection = typeof dotAgentBindings.$inferSelect;

export type DirectTaskPolicy = {
  provider: Connection["providerKind"];
  prefix: "paperclip_grok" | "paperclip_dot" | "paperclip_duet";
  label: string;
  createKey: string;
  ready: (binding: Connection, grantId: string) => SQL;
  recoveryNeeded?: (db: Db, binding: Connection) => Promise<boolean>;
  recordContact?: (db: Db, binding: Connection) => Promise<void>;
  waitForTaskFinalization?: (db: Db, binding: Connection, taskId: string) => Promise<boolean>;
  measure?: <T>(phase: "connection" | "admission" | "contact" | "dispatch" | "recheck", run: () => Promise<T>) => Promise<T>;
  recheckReadiness?: boolean;
};

async function authorizeConnection(db: Db, principal: McpPrincipal, policy: DirectTaskPolicy) {
  const binding = await authorizeExternalBotBinding(db, principal, { provider: policy.provider });
  const { companyId, agentId, operatorId } = binding;
  const { grant, actor } = principal;
  if (actor.type !== "agent" || actor.agentId !== agentId || actor.companyId !== companyId ||
      actor.source !== "mcp_oauth" || actor.runId || grant.agentId !== agentId ||
      grant.userId !== operatorId || principal.company.id !== companyId) {
    throw new McpCapabilityError(`Use the paired ${policy.label} agent connection.`);
  }
  return binding;
}

type ConcurrentReadCheck = (principal: McpPrincipal, bindingId: string, operation: string) => Promise<boolean>;

class ManagedRunWithoutAssignment extends McpCapabilityError {}

async function assertAvailable(db: Db, principal: McpPrincipal, binding: Connection, policy: DirectTaskPolicy,
  canRead?: () => Promise<boolean>, detectFinalizing = false) {
  const { companyId, agentId } = binding;
  const [state, recovery] = await Promise.all([
    db.execute(sql`select ${externalOverlapSubqueriesSql(companyId, agentId, "direct")}, ${policy.ready(binding, principal.grant.id)} as verified`),
    policy.recoveryNeeded?.(db, binding),
  ]);
  const overlap = extractSingleSqlRow<{
    verified: boolean; hasHold: boolean; hasMuse: boolean; dotBindingId: string | null; hasClaimed: boolean;
  }>(state, "externalDirectTask");
  if (!overlap.verified || recovery || overlap.hasHold) {
    throw new McpCapabilityError(`Check ${policy.label} readiness and recovery in Paperclip before retrying.`);
  }
  if (overlap.hasMuse || overlap.dotBindingId || overlap.hasClaimed) {
    if (!overlap.hasMuse && overlap.hasClaimed && overlap.dotBindingId === binding.id && await canRead?.()) return;
    const message = "A managed assignment is active. Use its authorized tools or wait for it to finish.";
    if (detectFinalizing && !overlap.hasMuse && !overlap.dotBindingId) throw new ManagedRunWithoutAssignment(message);
    throw new McpCapabilityError(message);
  }
}

async function admitWrite(
  db: Db, principal: McpPrincipal, binding: Connection,
  policy: DirectTaskPolicy, operation: string, requestId: unknown,
) {
  const { companyId, agentId } = binding;
  const publications: ActivityPublication[] = [];
  await db.transaction(tx => withExternalAdmissionGuard(tx, companyId, agentId, async () => {
    const query = tx as unknown as Db;
    try {
      const current = await authorizeConnection(query, principal, policy);
      if (current.id !== binding.id || current.generation !== binding.generation) throw new McpApiError(403);
      await assertAvailable(query, principal, current, policy);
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

export function directTaskTools(db: Db, api: ApiDispatch, origin: () => string, policy: DirectTaskPolicy, permitsConcurrentRead: ConcurrentReadCheck) {
  const measure: NonNullable<DirectTaskPolicy["measure"]> = policy.measure ?? ((_phase, run) => run());
  return [...directTaskReads(policy.prefix), ...directTaskWrites(policy.prefix, policy.label, policy.createKey)].map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
    annotations: {
      readOnlyHint: !tool.write, destructiveHint: !!tool.destructive, idempotentHint: true, openWorldHint: !!tool.write,
    },
    async call(principal: McpPrincipal, raw: unknown): Promise<Record<string, unknown>> {
      const args: Record<string, unknown> = { ...tool.schema.parse(raw), companyId: principal.grant.companyId };
      const binding = await measure("connection", () => authorizeConnection(db, principal, policy));
      const { agentId, companyId, operatorId } = binding;
      const bound: McpPrincipal = {
        ...principal, actor: { type: "agent", source: "mcp_oauth", agentId, companyId, authorizingUserId: operatorId },
      };
      const admitNew = (query: Db, detectFinalizing = false) => measure("admission", async () => {
        await assertAvailable(query, bound, binding, policy, tool.write ? undefined :
          () => permitsConcurrentRead(bound, binding.id, tool.name.slice(policy.prefix.length + 1)), detectFinalizing);
        const budgets = tool.write ? budgetServiceInTransaction(query) : budgetService(query);
        if (await budgets.getInvocationBlock(companyId, agentId)) {
          throw new McpCapabilityError("Check the agent's budget in Paperclip before retrying.");
        }
      });
      if (!tool.write) {
        const waitForFinalization = tool.name === `${policy.prefix}_get_task` ? policy.waitForTaskFinalization : undefined;
        try {
          await admitNew(db, Boolean(waitForFinalization));
        } catch (error) {
          if (!(error instanceof ManagedRunWithoutAssignment) || !waitForFinalization || typeof args.taskId !== "string" ||
              !await waitForFinalization(db, binding, args.taskId)) throw error;
          const current = await measure("connection", () => authorizeConnection(db, principal, policy));
          if (current.id !== binding.id || current.generation !== binding.generation || current.operatorId !== operatorId) {
            throw new McpCapabilityError(`${policy.label} connection changed. Check the task in Paperclip.`);
          }
          await admitNew(db, true).catch(recheckError => {
            if (recheckError instanceof ManagedRunWithoutAssignment) {
              throw new McpCapabilityError("Paperclip could not verify this task yet. Its work may still be finalizing. Check the task in Paperclip or retry this read. Avoid repeating any writes.");
            }
            throw recheckError;
          });
        }
      }
      if (policy.recordContact) await measure("contact", () => policy.recordContact!(db, binding));
      let reserved = false;
      const write = async (receiptId: string) => {
        reserved = true;
        await measure("admission", () => admitWrite(db, bound, binding, policy, tool.name, args.requestId));
        const actor = { ...bound.actor, mcpMutationReceiptId: receiptId };
        return measure("dispatch", () => tool.run({ ...bound, actor }, args, api, origin()));
      };
      const result = tool.write
        ? await executeMcpMutation(db, bound, tool.name, args, write, async saved => {
          const id = z.uuid().parse(object(saved.task).id ?? object(saved.comment).issueId);
          await readTaskCore(bound, id, api);
        }, admitNew).finally(() => reserved ? resumeQueuedWork(db, binding) : undefined)
        : await measure("dispatch", () => tool.run(bound, args, api, origin()));
      const unconfirmed = result.outcome === "unknown" || result.outcome === "rejected";
      if (unconfirmed && !policy.recheckReadiness) return result;
      await measure("recheck", async () => {
        const current = await authorizeExternalBotBinding(db, bound, { provider: policy.provider });
        if (current.id !== binding.id || current.generation !== binding.generation || current.operatorId !== operatorId) {
          throw new McpCapabilityError(`${policy.label} connection changed. Check the action in Paperclip before retrying.`);
        }
        if (policy.recheckReadiness) {
          const state = await db.execute(sql`select ${policy.ready(current, principal.grant.id)} as verified`);
          if (!extractSingleSqlRow<{ verified: boolean }>(state, "externalDirectTask").verified) {
            throw new McpCapabilityError(`Check ${policy.label} readiness in Paperclip before retrying.`);
          }
        }
      });
      return unconfirmed ? result : { outcome: "completed", result };
    },
  }));
}
