import { and, asc, eq, sql } from "drizzle-orm";
import { grokBotDispatches, grokBotRoutines, type Db } from "@paperclipai/db";
import { grokRoutineService } from "./routine.js";
import type { deliverGrokRoutineWake } from "./webhook.js";
import { externalBotEnabled } from "../external-bot-authority.js";
import { registerDeadlineWork } from "../deadline-work.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { McpOAuthError } from "../public-mcp/oauth.js";

export function createGrokRoutineDispatcher(db: Db, isBackgroundWorkEnabled: () => boolean = () => true, deliver?: typeof deliverGrokRoutineWake) {
  let running: Promise<void> | null = null;
  let enabled = false;
  const prepared = () => db.select({ dispatch: grokBotDispatches, agentId: grokBotRoutines.agentId }).from(grokBotDispatches)
    .innerJoin(grokBotRoutines, and(eq(grokBotRoutines.id, grokBotDispatches.routineId), eq(grokBotRoutines.companyId, grokBotDispatches.companyId)))
    .where(sql`${grokBotDispatches.status} = 'prepared'`)
    .orderBy(asc(grokBotDispatches.createdAt), asc(grokBotDispatches.id));
  function tick(signal?: AbortSignal): Promise<void> {
    if (running) return running;
    running = (async () => {
      if (!isBackgroundWorkEnabled() || signal?.aborted) return;
      enabled = await externalBotEnabled(db, "grok_bot");
      if (!enabled) return;
      const service = grokRoutineService(db, deliver);
      const failures: unknown[] = [];
      const batch = await prepared().limit(10);
      // A work wake holds a database connection through HTTP. Keep a small
      // bound and preserve the selection order for each individual Bot.
      const byBinding = new Map<string, typeof batch>();
      for (const entry of batch) {
        const queue = byBinding.get(entry.dispatch.bindingId);
        if (queue) queue.push(entry);
        else byBinding.set(entry.dispatch.bindingId, [entry]);
      }
      async function dispatchOne({ dispatch, agentId }: (typeof batch)[number]) {
        try {
          if (dispatch.expiresAt > new Date()) {
            await service.send(dispatch.companyId, agentId, dispatch.id);
            return;
          }
        } catch (error) {
          if (!(error instanceof McpOAuthError) || error.code !== "access_denied") throw error;
        }
        await db.update(grokBotDispatches).set({ status: "cancelled", updatedAt: new Date() })
          .where(and(eq(grokBotDispatches.id, dispatch.id), eq(grokBotDispatches.companyId, dispatch.companyId), eq(grokBotDispatches.status, "prepared")));
      }
      const queues = byBinding.values();
      async function consume() {
        for (const queue of queues) {
          for (const entry of queue) {
            if (signal?.aborted || !isBackgroundWorkEnabled()) return;
            try {
              await dispatchOne(entry);
            } catch (error) {
              failures.push(error);
            }
          }
        }
      }
      const results = await Promise.allSettled([consume(), consume()]);
      for (const result of results) if (result.status === "rejected") failures.push(result.reason);
      // Retry the scan through the coordinator. Only still-prepared intents
      // are eligible, including when a failed claim's commit was uncertain.
      if (failures.length) throw new AggregateError(failures, "Grok routine dispatch interrupted");
    })().finally(() => { running = null; });
    return running;
  }
  return {
    tick,
    start: (coordinator: ReturnType<typeof createDeliveryWorkCoordinator>) => registerDeadlineWork(coordinator, DELIVERY_QUEUES.grokDispatch, {
      run: tick,
      next: async () => enabled && (await prepared().limit(1)).length > 0 ? Date.now() : null,
      canRun: isBackgroundWorkEnabled,
      bypassConcurrencyLimit: true,
      retryMs: 1000,
    }),
  };
}
