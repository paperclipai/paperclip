import type { agents, Db } from "@paperclipai/db";
import { aiRuntimeConnectionBindingSchema } from "@paperclipai/shared";
import { museDispatchMustWait } from "../../modules/external-agents/index.js";
import { dotRunnerBroker } from "../dot-runner-broker.js";

/** Only gates fresh starts. The queue retains ownership of a held run. */
export async function canStartNewExternalBotWork(db: Db, agent: typeof agents.$inferSelect): Promise<boolean> {
  const { provider, externalBindingId, museBindingId } = agent.adapterConfig;
  if (agent.adapterType !== "paperclip_runner" || (provider !== "grok_bot" && provider !== "muse")) return true;
  const connection = aiRuntimeConnectionBindingSchema.safeParse(agent.runtimeConfig?.aiConnection);
  if (connection.success && connection.data.mode === "router") return true;
  if (provider === "muse") {
    return !await museDispatchMustWait(db, agent.companyId, agent.id, museBindingId);
  }
  return dotRunnerBroker(db).canStartNewWork(agent.companyId, agent.id,
    typeof externalBindingId === "string" && externalBindingId.trim() ? externalBindingId : "");
}
