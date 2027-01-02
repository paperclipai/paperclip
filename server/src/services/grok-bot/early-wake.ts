import type { heartbeatRuns, agents, Db } from "@paperclipai/db";
import { aiRuntimeConnectionBindingSchema } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { externalBotEnabled } from "../external-bot-authority.js";
import { grokRoutineService } from "./routine.js";

/**
 * Grok takes several seconds to start a routine, and the Runner takes several to
 * prepare the work. Start both at once for a person's chat message. The wake
 * carries references only, and its acknowledgement waits for the admitted offer.
 * Retries keep the normal wake, so an outage cannot start a routine per attempt.
 */
export async function startEarlyGrokChatWake(
  db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">,
  agent: Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig" | "runtimeConfig">,
) {
  const { provider, externalBindingId } = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  const context = run.contextSnapshot;
  if (agent.adapterType !== "paperclip_runner" || provider !== "grok_bot" || typeof externalBindingId !== "string" || !externalBindingId
    || run.retryOfRunId || context?.source !== "issue.comment" || context.conversationMode !== true
    || context.grokProactiveRequest) return;
  // A router picks the provider later, so Grok may not be the one that answers.
  const connection = aiRuntimeConnectionBindingSchema.safeParse(agent.runtimeConfig?.aiConnection);
  if (connection.success && connection.data.mode === "router") return;
  try {
    if (await externalBotEnabled(db, "grok_bot")) await grokRoutineService(db).reserveEarlyChatWake(run, externalBindingId);
  } catch (err) {
    // The normal wake still follows when the run offers its work.
    logger.warn({ err, runId: run.id }, "Early Grok chat wake was skipped");
  }
}
