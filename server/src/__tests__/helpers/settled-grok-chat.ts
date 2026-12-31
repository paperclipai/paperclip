import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { dotMailboxItems, dotRunnerAssignments, dotRunnerOperations, heartbeatRuns, type Db } from "@paperclipai/db";
import { idleExternalAgentHistoryChecks } from "../../modules/external-agents/index.js";
import { explainGenericPlanTree, flattenRawPlan } from "./query-plan.js";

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
    { ...history, sourceEventId: assignmentId, kind: "assignment", references: {} },
    { ...history, sourceEventId: operations[1]!.sourceEventId, kind: "operation_result", references: {} },
  ]);
  return { runId, assignmentId, operations };
}

export async function checkGrokHistoryBudget(db: Db, binding: { companyId: string; agentId: string; id: string }) {
  const { companyId, agentId, id: bindingId } = binding;
  const dt = new Date();
  const { assignmentId, operations } = await seedSettledGrokChat(db, companyId, agentId, bindingId, dt);
  const other = await seedSettledGrokChat(db, companyId, agentId, bindingId, dt);
  const results = Array.from({ length: 512 }, () => randomUUID());
  await db.insert(dotRunnerOperations).values(results.map(sourceEventId => ({
    ...operations[1]!, sourceEventId, requestId: randomUUID(),
  })));
  await db.insert(dotMailboxItems).values(results.map(sourceEventId => ({
    companyId, bindingId, bindingGeneration: 1, assignmentId, sourceEventId, kind: "operation_result" as const, references: {},
  })));
  const rows = results.length + operations.length + other.operations.length;
  const reasons = ["dot_runner_assignments", "dot_runner_operations", "dot_mailbox_items"];
  const checks = idleExternalAgentHistoryChecks.filter(check => reasons.includes(check.reason));
  expect(checks).toHaveLength(reasons.length);
  for (const { reason, query } of checks) {
    const plan = await explainGenericPlanTree(db, { query: `SELECT 1 WHERE EXISTS (${query})`, params: [] });
    expect(plan["Actual Rows"], reason).toBe(0);
    const visits = flattenRawPlan(plan).filter(node => node["Relation Name"] === "dot_runner_operations")
      .reduce((sum, node) => sum + Number(node["Actual Loops"])
        * (Number(node["Actual Rows"]) + Number(node["Rows Removed by Filter"] ?? 0)), 0);
    expect(visits, reason).toBeGreaterThan(0);
    expect(visits, reason).toBeLessThanOrEqual(6 * rows);
  }
  await db.update(dotRunnerOperations).set({ sourceEventId: null })
    .where(eq(dotRunnerOperations.requestId, other.operations[2]!.requestId));
  for (const { reason, query } of checks) {
    expect(await db.$client.unsafe(`${query} LIMIT 1`), reason).toHaveLength(1);
  }
}
