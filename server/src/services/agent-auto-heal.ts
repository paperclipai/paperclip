import { eq, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

export async function autoHealStuckAgentsOnStartup(db: Db): Promise<{ healed: number }> {
  let healed = 0;
  try {
    const candidateAgents = await db
      .select({
        id: agents.id,
        name: agents.name,
        status: agents.status,
        lifecycleState: agents.lifecycleState,
        pauseReason: agents.pauseReason,
        metadata: agents.metadata,
      })
      .from(agents)
      .where(sql`${agents.status} != 'terminated'`);

    for (const agent of candidateAgents) {
      const meta =
        agent.metadata && typeof agent.metadata === "object"
          ? { ...(agent.metadata as Record<string, unknown>) }
          : {};
      const isSetupPending = meta.setupAdapterPending === true;
      const isStuckLifecycle =
        agent.lifecycleState === "preparing" || agent.lifecycleState === "verifying";
      const isStuckSetupPause = agent.status === "paused" && agent.pauseReason === "setup";

      if (isStuckLifecycle || isSetupPending || isStuckSetupPause) {
        if (isSetupPending) {
          delete meta.setupAdapterPending;
        }
        await db
          .update(agents)
          .set({
            lifecycleState: "ready",
            status: "idle",
            pauseReason: null,
            pausedAt: null,
            lifecycleError: null,
            lifecycleOperation: null,
            lifecycleHolds: [],
            metadata: meta,
            updatedAt: new Date(),
          })
          .where(eq(agents.id, agent.id));

        healed++;
        logger.info(
          {
            agentId: agent.id,
            agentName: agent.name,
            previousState: agent.lifecycleState,
            previousStatus: agent.status,
          },
          "Auto-healed stuck agent to ready/idle state on server startup",
        );
      }
    }
    if (healed > 0) {
      logger.info({ healed }, "Completed auto-healing stuck agents on server startup");
    }
  } catch (err) {
    logger.warn({ err }, "autoHealStuckAgentsOnStartup encountered an error, continuing startup");
  }
  return { healed };
}
