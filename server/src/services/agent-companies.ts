import { agents, type Db } from "@paperclipai/db";
import { inArray } from "drizzle-orm";

/** The company of each named agent that exists. */
export async function listAgentCompanies(db: Db, agentIds: string[]): Promise<Map<string, string>> {
  if (agentIds.length === 0) return new Map();
  const rows = await db
    .select({ id: agents.id, companyId: agents.companyId })
    .from(agents)
    .where(inArray(agents.id, agentIds));
  return new Map(rows.map((row) => [row.id, row.companyId]));
}
