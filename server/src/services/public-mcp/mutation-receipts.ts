import { and, eq } from "drizzle-orm";
import { type Db, mcpMutationReceipts as receipts } from "@paperclipai/db";
import { McpApiError, McpCapabilityError, stable } from "./contracts.js";
import { hashMcpSecret, type McpPrincipal } from "./oauth.js";

export async function executeMcpMutation(
  db: Db,
  principal: McpPrincipal,
  name: string,
  args: Record<string, unknown>,
  execute: (receiptId: string) => Promise<Record<string, unknown>>,
  authorizeReplay?: (result: Record<string, unknown>) => Promise<void>,
  admitNew?: (db: Db) => Promise<void>,
): Promise<Record<string, unknown>> {
  const { id: grantId, userId, companyId } = principal.grant;
  const agentId = principal.actor.type === "agent" ? principal.actor.agentId : undefined;
  const operation = agentId ? `${name}:${agentId}` : name;
  const requestId = String(args.requestId);
  const canonicalId = agentId ? requestId.toLowerCase() : requestId;
  const argumentsHash = hashMcpSecret(stable(canonicalId === requestId ? args : { ...args, requestId: canonicalId }));
  const reserve = (query: Pick<Db, "insert">) => query.insert(receipts).values({
    grantId, userId, companyId, operation, requestId, argumentsHash,
  }).onConflictDoNothing().returning();
  const [receipt] = admitNew
    ? await db.transaction(async tx => {
      const inserted = await reserve(tx);
      if (inserted.length > 0) await admitNew(tx as unknown as Db);
      return inserted;
    })
    : await reserve(db);
  if (!receipt) {
    const [existing] = await db.select().from(receipts).where(and(
      eq(receipts.companyId, companyId), eq(receipts.userId, userId),
      eq(receipts.operation, operation), eq(receipts.requestId, requestId),
    ));
    const matchesLegacySpelling = () => canonicalId !== requestId && existing?.argumentsHash === hashMcpSecret(stable(args));
    if (!existing || (existing.argumentsHash !== argumentsHash && !matchesLegacySpelling())) {
      throw new McpCapabilityError("requestId was already used with different arguments.");
    }
    if (agentId && existing.grantId !== grantId) {
      throw new McpCapabilityError("This request belongs to an earlier connection. Check its outcome in Paperclip.");
    }
    if (existing.status === "completed" && existing.result) {
      if (existing.result.outcome !== "rejected") await authorizeReplay?.(existing.result);
      return existing.result;
    }
    return { outcome: "unknown", requestId, message: "This action is in progress or its outcome is unknown. Inspect tasks/comments in Paperclip before taking another action. Do not retry with a new requestId." };
  }
  const reserved = and(eq(receipts.companyId, companyId), eq(receipts.id, receipt.id));
  try {
    const result = await execute(receipt.id);
    await db.update(receipts).set({ status: "completed", result }).where(reserved);
    return result;
  } catch (error) {
    if (error instanceof McpApiError && error.status < 500) {
      const result = { outcome: "rejected", requestId, status: error.status, message: error.message, ...error.details };
      await db.update(receipts).set({ status: "completed", result }).where(reserved);
      return result;
    }
    await db.update(receipts).set({ status: "unknown" }).where(reserved);
    return { outcome: "unknown", requestId, message: "Paperclip did not confirm this action. Inspect the task and comments before another action; do not retry with a new requestId." };
  }
}
