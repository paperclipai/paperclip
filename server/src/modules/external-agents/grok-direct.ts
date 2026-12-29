import { agents, companies, grokBotRoutines } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { grokRoutineService } from "../../services/grok-bot/routine.js";
import { timeGrokPhase } from "../../services/public-mcp/agent-mcp-timing.js";
import type { DirectTaskPolicy } from "./direct-task-tools.js";

export const grokDirectTaskPolicy = {
  provider: "grok_bot",
  prefix: "paperclip_grok",
  label: "Grok Bot",
  createKey: "grok-mcp",
  ready: ({ companyId, agentId, id, generation }, grantId) => sql`exists (
    select 1 from ${grokBotRoutines}
    join ${companies} on ${companies.id} = ${grokBotRoutines.companyId}
    join ${agents} on ${agents.companyId} = ${companies.id} and ${agents.id} = ${grokBotRoutines.agentId}
    where ${grokBotRoutines.companyId} = ${companyId} and ${companies.status} = 'active'
      and ${grokBotRoutines.agentId} = ${agentId} and ${agents.lifecycleState} = 'ready'
      and ${grokBotRoutines.bindingId} = ${id}
      and ${grokBotRoutines.bindingGeneration} = ${generation}
      and ${grokBotRoutines.verifiedAt} is not null and ${grokBotRoutines.verifiedGrantId} = ${grantId}
  )`,
  recoveryNeeded: (db, { companyId, agentId }) => grokRoutineService(db).recoveryNeeded(companyId, agentId),
  recordContact: async (db, { companyId, id, generation }) => {
    await db.update(grokBotRoutines).set({ lastContactAt: sql`statement_timestamp()` }).where(and(
      eq(grokBotRoutines.companyId, companyId), eq(grokBotRoutines.bindingId, id),
      eq(grokBotRoutines.bindingGeneration, generation),
      sql`(${grokBotRoutines.lastContactAt} IS NULL OR ${grokBotRoutines.lastContactAt} < statement_timestamp() - interval '1 second')`,
    ));
  },
  measure: timeGrokPhase,
} satisfies DirectTaskPolicy;
