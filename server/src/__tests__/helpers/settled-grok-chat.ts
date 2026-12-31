import { randomUUID } from "node:crypto";
import { dotMailboxItems, dotRunnerAssignments, dotRunnerOperations, heartbeatRuns, type Db } from "@paperclipai/db";

export async function seedSettledGrokChat(db: Db, companyId: string, agentId: string, bindingId: string, dt: Date) {
  const runId = randomUUID(), assignmentId = randomUUID();
  const history = { companyId, bindingId, bindingGeneration: 1, assignmentId };
  await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, driverKind: "grok_bot_mcp",
    status: "succeeded", finishedAt: dt, resultJson: { summary: "Synthetic chat reply" } });
  await db.insert(dotRunnerAssignments).values({
    id: assignmentId, companyId, bindingId, bindingGeneration: 1, runId, agentId, normalizedSessionId: "chat",
    turnId: "answer", controllerGeneration: 1, catalogDigest: "d".repeat(64), status: "settled",
    projection: {}, acceptBy: dt, expiresAt: dt, acceptedAt: dt, settledAt: dt,
  });
  const operations = ["accept", "tool", "finish"].map(action => ({ companyId, assignmentId,
    requestId: randomUUID(), digest: "e".repeat(64), sourceEventId: randomUUID(), command: { action },
    status: "completed" as const, outcome: { status: action === "accept" ? "accepted" : "completed" } }));
  await db.insert(dotRunnerOperations).values(operations);
  await db.insert(dotMailboxItems).values([
    { ...history, sourceEventId: "chat", kind: "assignment", references: {} },
    { ...history, sourceEventId: "receipt", kind: "operation_result", references: {} },
  ]);
  return { runId, assignmentId, operations };
}
