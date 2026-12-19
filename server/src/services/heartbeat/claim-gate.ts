import { agents, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";

export class RunClaimGateClosed extends Error {
  constructor(
    readonly agentId: string,
    readonly expectedAdapterType: string,
    readonly currentAdapterType: string,
  ) {
    super("The agent's adapter changed after this claim read the agent; the run stays queued for the current adapter.");
    this.name = "RunClaimGateClosed";
  }
}

export async function assertRunClaimGateOpen(
  tx: Pick<Db, "select">,
  run: { companyId: string; agentId: string },
  expectedAdapterType: string,
) {
  const [agent] = await tx.select({ adapterType: agents.adapterType }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (agent && agent.adapterType !== expectedAdapterType) {
    throw new RunClaimGateClosed(run.agentId, expectedAdapterType, agent.adapterType);
  }
}
