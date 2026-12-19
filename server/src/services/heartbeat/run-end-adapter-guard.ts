import { eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { retryTransientLockContention } from "../transient-lock-contention.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type RunEndWriteTarget = "runtime_state" | "task_session";

export async function lockAgentAdapterForRunEndWrite(
  tx: Pick<Transaction, "select">,
  agentId: string,
  runAdapterType: string,
): Promise<string | null> {
  const [row] = await tx
    .select({ adapterType: agents.adapterType })
    .from(agents)
    .where(eq(agents.id, agentId))
    .for("share");
  if (!row || row.adapterType === runAdapterType) return null;
  return row.adapterType;
}

export async function withRunEndAdapterGuard<T>(
  db: Db,
  input: { agentId: string; runAdapterType: string; target: RunEndWriteTarget; runId?: string | null },
  write: (tx: Transaction) => Promise<T>,
): Promise<{ skipped: false; value: T } | { skipped: true; currentAdapterType: string }> {
  const outcome = await retryTransientLockContention(() => db.transaction(async (tx) => {
    const currentAdapterType = await lockAgentAdapterForRunEndWrite(tx, input.agentId, input.runAdapterType);
    if (currentAdapterType !== null) return { skipped: true as const, currentAdapterType };
    return { skipped: false as const, value: await write(tx) };
  }));
  if (outcome.skipped) {
    logger.warn({
      agentId: input.agentId,
      runId: input.runId ?? null,
      target: input.target,
      runAdapterType: input.runAdapterType,
      currentAdapterType: outcome.currentAdapterType,
    }, "skipped run-end write: agent adapter changed after the run started");
  }
  return outcome;
}

export function runEndWriteSkippedEvent(target: RunEndWriteTarget, runAdapterType: string, currentAdapterType: string) {
  const what = target === "runtime_state" ? "runtime state" : "task session";
  return {
    eventType: "lifecycle",
    stream: "system" as const,
    level: "warn" as const,
    message: `Agent adapter changed from ${runAdapterType} to ${currentAdapterType} after this run started; its ${what} was not saved.`,
    payload: { reason: "agent_adapter_changed", target, runAdapterType, currentAdapterType },
  };
}
