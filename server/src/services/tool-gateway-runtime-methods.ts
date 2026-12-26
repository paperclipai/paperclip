import type { Db } from "@paperclipai/db";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "./assigned-mcp-invalidation-guard.js";
import { type ConnectionManagementContext } from "./connection-management.js";
import { backgroundPollDelayMs, type McpTaskRecordStatus } from "./mcp-tasks.js";
import { logger } from "../middleware/logger.js";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { toolGatewaySessions, toolMcpGatewayTokens, toolMcpTasks } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { ToolRuntimeSupervisorError } from "./tool-runtime-supervisor.js";
import { ToolGatewayHttpError } from "./tool-gateway-helpers.js";
import type { createToolRuntimeSupervisor } from "./tool-runtime-supervisor.js";

export type McpTaskWake = (task: {
  companyId: string; agentId: string; issueId: string; taskRecordId: string; toolName: string; status: string;
  /** Distinct per reason, so one wake is requested per settlement or new question. */
  wakeKey: string;
}) => Promise<void>;

type Ctx = {
  MCP_TASK_WORKER_LEASE_MS: any;
  db: Db;
  mcpTasksEnabled: (...args: any[]) => Promise<any>;
  pollStoredMcpTask: (...args: any[]) => Promise<any>;
  runtimeSupervisor: ReturnType<typeof createToolRuntimeSupervisor>;
  updateMcpTask: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayRuntimeMethods(ctx: Ctx) {
  const { MCP_TASK_WORKER_LEASE_MS, db, mcpTasksEnabled, pollStoredMcpTask, runtimeSupervisor, updateMcpTask } = ctx;
  return {
    async pollDueMcpTasks(input: { signal?: AbortSignal; limit?: number; wake?: McpTaskWake } = {}) {
      if (!(await mcpTasksEnabled())) return { processed: 0 };
      const now = new Date();
      const due = await db.select().from(toolMcpTasks).where(and(
        lte(toolMcpTasks.nextPollAt, now),
        or(isNull(toolMcpTasks.leaseExpiresAt), lte(toolMcpTasks.leaseExpiresAt, now)),
      )).orderBy(asc(toolMcpTasks.nextPollAt)).limit(input.limit ?? 25);
      let processed = 0;
      for (const candidate of due) {
        if (input.signal?.aborted) break;
        const owner = `worker:${randomUUID()}`;
        const [claimed] = await db.update(toolMcpTasks).set({ leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + MCP_TASK_WORKER_LEASE_MS), updatedAt: new Date() })
          .where(and(
            eq(toolMcpTasks.id, candidate.id), eq(toolMcpTasks.companyId, candidate.companyId),
            eq(toolMcpTasks.nextPollAt, candidate.nextPollAt!),
            or(isNull(toolMcpTasks.leaseExpiresAt), lte(toolMcpTasks.leaseExpiresAt, now)),
          )).returning();
        if (!claimed) continue;
        try {
          await pollStoredMcpTask(claimed, owner, input.wake, input.signal);
        } catch (error) {
          logger.warn({ err: error, companyId: claimed.companyId, taskRecordId: claimed.id }, "provider task poll failed");
          await updateMcpTask(claimed, {
            leaseExpiresAt: null, leaseOwner: null, pollFailures: claimed.pollFailures + 1,
            nextPollAt: new Date(Date.now() + backgroundPollDelayMs({ pollIntervalMs: claimed.pollIntervalMs, status: claimed.status as McpTaskRecordStatus, failures: claimed.pollFailures + 1 })),
          }, { owner }).catch(() => undefined);
        }
        processed += 1;
      }
      return { processed };
    },

    /** The next time a stored provider task needs attention, or null when none does. */
    async nextMcpTaskPollAt(): Promise<number | null> {
      if (!(await mcpTasksEnabled())) return null;
      const [row] = await db.select({
        at: sql<string | Date | null>`min(greatest(${toolMcpTasks.nextPollAt}, coalesce(${toolMcpTasks.leaseExpiresAt}, ${toolMcpTasks.nextPollAt})))`,
      }).from(toolMcpTasks).where(sql`${toolMcpTasks.nextPollAt} is not null`);
      return row?.at ? new Date(row.at).getTime() : null;
    },

    async nextCredentialExpiryAt(): Promise<number | null> {
      const [row] = await db.execute<{ at: string | Date | null }>(sql`
        select min(expires_at) as at from (
          (select ${toolMcpGatewayTokens.expiresAt} as expires_at from ${toolMcpGatewayTokens}
            where ${toolMcpGatewayTokens.expiresAt} is not null
            order by ${toolMcpGatewayTokens.expiresAt} limit 1)
          union all
          (select ${toolGatewaySessions.expiresAt} as expires_at from ${toolGatewaySessions}
            order by ${toolGatewaySessions.expiresAt} limit 1)
        ) expiries
      `);
      return row?.at == null ? null : new Date(row.at).getTime();
    },

    async cleanupExpiredSessions(input: { now?: Date; singleBatch?: boolean } = {}) {
      const now = input.now ?? new Date();
      let deletedCount = 0;
      while (true) {
        const expiredTokens = await db.select({ id: toolMcpGatewayTokens.id })
          .from(toolMcpGatewayTokens)
          .where(lte(toolMcpGatewayTokens.expiresAt, now))
          .orderBy(asc(toolMcpGatewayTokens.expiresAt), asc(toolMcpGatewayTokens.id))
          .limit(500);
        if (expiredTokens.length > 0) {
          await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
            db.delete(toolMcpGatewayTokens)
              .where(and(inArray(toolMcpGatewayTokens.id, expiredTokens.map((token) => token.id)), lte(toolMcpGatewayTokens.expiresAt, now)))
              .returning({ id: toolMcpGatewayTokens.id }),
          );
        }
        const expiredSessions = await db.select({ id: toolGatewaySessions.id })
          .from(toolGatewaySessions)
          .where(lte(toolGatewaySessions.expiresAt, now))
          .orderBy(asc(toolGatewaySessions.expiresAt), asc(toolGatewaySessions.id))
          .limit(500);
        if (expiredSessions.length > 0) {
          const rows = await db.delete(toolGatewaySessions)
            .where(and(inArray(toolGatewaySessions.id, expiredSessions.map((session) => session.id)), lte(toolGatewaySessions.expiresAt, now)))
            .returning({ id: toolGatewaySessions.id });
          deletedCount += rows.length;
        }
        // The worker schedules the next page; one-shot startup/manual callers
        // must finish the backlog without relying on another scheduled pass.
        if (input.singleBatch || (expiredTokens.length < 500 && expiredSessions.length < 500)) break;
      }
      return { deletedCount };
    },

    async listRuntimeSlots(companyId?: string) {
      return runtimeSupervisor.listSlots(companyId);
    },

    async stopRuntimeSlot(input: {
      companyId: string;
      slotId: string;
      actor?: { agentId?: string | null; runId?: string | null };
      managementContext?: ConnectionManagementContext;
    }) {
      await input.managementContext?.reauthorize();
      try {
        const result = await runtimeSupervisor.stopSlot({
          companyId: input.companyId,
          slotId: input.slotId,
          agentId: input.actor?.agentId ?? null,
          runId: input.actor?.runId ?? null,
        });
        if (input.managementContext) await logActivity(db, { companyId: input.companyId, ...input.managementContext.audit,
          action: "tool_runtime.stopped", entityType: "tool_runtime_slot", entityId: input.slotId });
        return result;
      } catch (err) {
        if (err instanceof ToolRuntimeSupervisorError) {
          throw new ToolGatewayHttpError(
            err.status,
            err.message,
            err.reasonCode,
            err.details,
          );
        }
        throw err;
      }
    },

    async restartRuntimeSlot(input: {
      companyId: string;
      slotId: string;
      actor?: { agentId?: string | null; runId?: string | null };
      managementContext?: ConnectionManagementContext;
    }) {
      await input.managementContext?.reauthorize();
      try {
        const result = await runtimeSupervisor.restartSlot({
          companyId: input.companyId,
          slotId: input.slotId,
          agentId: input.actor?.agentId ?? null,
          runId: input.actor?.runId ?? null,
        });
        if (input.managementContext) await logActivity(db, { companyId: input.companyId, ...input.managementContext.audit,
          action: "tool_runtime.restarted", entityType: "tool_runtime_slot", entityId: input.slotId });
        return result;
      } catch (err) {
        if (err instanceof ToolRuntimeSupervisorError) {
          throw new ToolGatewayHttpError(
            err.status,
            err.message,
            err.reasonCode,
            err.details,
          );
        }
        throw err;
      }
    },
  };
}
